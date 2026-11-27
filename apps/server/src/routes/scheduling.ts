// Heats: making a round's schedule, removing it, and fitting the heats not yet
// raced to the round's racers now (late arrivals in, no-shows out).

import { heatName } from '../domain/race-events.ts';
import { action, field, refuse, ReplySink } from '../calls/define.ts';
import { Replay } from '../domain/replay.ts';
import { recordAction, toIntOrZero } from '../domain/racers.ts';
import { advanceHeat, getRunningRound, setRacingState } from '../domain/racing.ts';
import { injectInWorker, nRunsPerLane, ScheduleAdjuster, updateRaceChart } from '../domain/reschedule.ts';
import { assignMasterHeats, countOneBits, resultsExist, scheduleOneRound } from '../domain/schedule.ts';
import { Permission } from '../session/permissions.ts';
import { consolePollFor, readyForPolls } from './live-screens.ts';

const OVERALL_TIME_LIMIT = 60; // seconds for the whole request

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export const scheduleGenerate = action({
  name: 'schedule.generate',
  permission: Permission.ControlRace,
  ready: readyForPolls,
  input: { roundid: field.id(), n_times_per_lane: field.int(1) },
  async run(ctx, input) {
    const { db, settings, session } = ctx;
    const { roundid } = input;
    // Lanes actually in use (the track may have unused lanes)
    const nlanes = settings.integer('lane_count', 0) - countOneBits(settings.integer('unused-lane-mask', 0));
    if (nlanes <= 0) refuse('nlanes', "Number of lanes hasn't been determined.");
    if (await resultsExist(db, roundid)) refuse('results-exist', 'Race results already exist for this round');
    const sink = new ReplySink();
    const made = await scheduleOneRound(db, settings, roundid, nlanes, input.n_times_per_lane, sink);
    await assignMasterHeats(db);
    if (settings.boolean('use-master-sched')) {
      await advanceHeat({ db, settings, replay: await Replay.load(db, session.homedir), json: sink }, await getRunningRound(db, settings), 'next-up', false);
    }
    if (!made) refuse('too-few-racers', 'There need to be at least two racers checked in to generate a schedule.');
    ctx.log(`Made the schedule for ${await heatName(db, roundid, null)}`);
    return { ...sink.reply(), ...await consolePollFor(ctx) };
  },
});

/** Removes a round's heats (and stops racing it, if it's racing). */
export const scheduleUnschedule = action({
  name: 'schedule.unschedule',
  permission: Permission.ControlRace,
  ready: readyForPolls,
  input: { roundid: field.id() },
  async run(ctx, { roundid }) {
    const { db, settings, session } = ctx;
    const now = await getRunningRound(db, settings);
    const sink = new ReplySink();
    const racing = { db, settings, replay: await Replay.load(db, session.homedir), json: sink };
    ctx.log(`Removed the schedule for ${await heatName(db, roundid, null)}`);
    await db.run('DELETE FROM RaceChart WHERE roundid = :roundid', { roundid });
    await assignMasterHeats(db);
    if (now.roundid !== null && now.roundid !== undefined && now.roundid !== false && now.roundid !== '' && roundid === Number(now.roundid)) {
      await setRacingState(racing, 0);
      await settings.set('RoundID', -1);
      await settings.set('Heat', -1);
      await recordAction(db, { action: 'heat.*advance', roundid: -1, heat: -1 });
      await settings.set('ClassID', -1);
    }
    if (settings.boolean('use-master-sched')) await advanceHeat(racing, await getRunningRound(db, settings), 'next-up', false);
    return { ...sink.reply(), ...await consolePollFor(ctx) };
  },
});

/** Fits the unraced heats to the round's racers now; with racerid, adds just that racer. */
export const scheduleReschedule = action({
  name: 'schedule.reschedule',
  permission: Permission.ControlRace,
  ready: readyForPolls,
  input: { roundid: field.id(), racerid: field.int(0), 'dry-run': field.bool(false), trace: field.bool(false) },
  async run(ctx, input) {
    const { db, settings, session } = ctx;
    const { roundid, trace } = input;
    const racerid = input.racerid || null;
    const dryRun = input['dry-run'];
    if (await nRunsPerLane(db, roundid) === null || await nRunsPerLane(db, roundid) === 0) refuse('no-heats', "A round with no heats can't be rescheduled.");
    const conflicting = settings.get('reschedule_underway');
    if (conflicting !== undefined && nowSeconds() - toIntOrZero(conflicting) < 2 * OVERALL_TIME_LIMIT) {
      refuse('busy', 'Another schedule adjustment is already underway');
    }
    const out = new ReplySink();
    await settings.set('reschedule_underway', nowSeconds());
    const racing = { db, settings, replay: await Replay.load(db, session.homedir), json: out };
    try {
      const t0 = nowSeconds();
      let adj = await ScheduleAdjuster.load(db, settings, roundid, trace, (await nRunsPerLane(db, roundid))!);
      await adj.removeDeparted();
      const t1 = nowSeconds();
      if (racerid !== null) {
        adj = (await injectInWorker(adj, [String(racerid)], null, t1)).adjuster;
      } else {
        // Every checked-in racer in the roster who isn't in the schedule yet
        const racerids = (await db
          .all<{ racerid: number }>(
            'SELECT racerid FROM Roster WHERE roundid = :roundid'
              + ' AND (SELECT passedinspection FROM RegistrationInfo WHERE racerid = Roster.racerid) = 1'
              + ' AND NOT EXISTS(SELECT 1 FROM RaceChart WHERE racerid = Roster.racerid AND roundid = :roundid2)',
            { roundid, roundid2: roundid },
          ))
          .map((r) => r.racerid);
        if (racerids.length > 0) {
          const result = await injectInWorker(adj, racerids, OVERALL_TIME_LIMIT, t1);
          adj = result.adjuster;
          // The race log gets each racer the new schedule tried to fit in
          for (const r of result.attempted) await recordAction(db, { action: 'schedule.*reschedule', racerid: r });
        }
      }
      const t2 = nowSeconds();
      await adj.squeezeOutByes(async () => {
        await setRacingState(racing, 0);
      });
      if (trace) out.set('adjuster', adj.toJson());
      const chart = adj.updatedRaceChart();
      if (chart === null) refuse('nochart', 'Unable to build new schedule');
      const renumbering = adj.renumberingMap();
      out.set('chart', adj.chartDebug());
      let t3 = t2;
      if (!dryRun) {
        await updateRaceChart(db, roundid, chart, renumbering);
        t3 = nowSeconds();
        await assignMasterHeats(db);
        // Racing carries on: the current heat is found again in the new schedule
        if (settings.boolean('use-master-sched')) await advanceHeat(racing, await getRunningRound(db, settings), 'next-up', false);
      }
      const t4 = nowSeconds();
      out.set('timing', {
        load: t1 - t0,
        inject: t2 - t1,
        update: t3 - t2,
        'master-heat': t4 - t3,
        internal: adj.times.size ? new Map(adj.times) : [],
      });
      await db.exec("UPDATE Kiosks SET page = '!' || page WHERE SUBSTR(page, 1, 1) <> '!'"); // every screen reloads
      if (!dryRun) ctx.log(racerid !== null ? `Added a late racer to the schedule for ${await heatName(db, roundid, null)}` : `Adjusted the schedule for ${await heatName(db, roundid, null)} to the racers here`);
      return { ...out.reply(), ...await consolePollFor(ctx) };
    } finally {
      await db.exec("DELETE FROM RaceInfo WHERE itemkey = 'reschedule_underway'");
    }
  },
});

export const schedulingCalls = [scheduleGenerate, scheduleUnschedule, scheduleReschedule] as const;
