// The Race Console's heat controls: starting racing (on autopilot, or a
// chosen heat), answering the bad-result guard, rerunning a heat and undoing
// that, and entering or clearing results by hand. Most add the console's poll
// to their reply.

import { heatName } from '../domain/race-events.ts';
import { rerunHeldHeat, startAutopilot } from '../domain/autopilot.ts';
import { action, field, refuse, ReplySink, type RunContext } from '../calls/define.ts';
import { type SqlValue, sqlDateTime, type TypedDb } from '../db/typed-db.ts';
import { maybeApplyRacingScene } from '../domain/kiosks.ts';
import { Replay } from '../domain/replay.ts';
import { TIMER_CONNECTED, TIMER_RUNNING, TIMER_STAGING, TimerState } from '../domain/timer.ts';
import {
  captureLastHeatResults,
  clearLastHeat,
  getLastHeat,
  parseHeatResults,
  writeHeatResults,
} from '../domain/heat-results.ts';
import {
  advanceHeat,
  getRacingState,
  getRunningRound,
  setCurrentHeat,
  setRacingState,
  type RacingContext,
} from '../domain/racing.ts';
import { Permission } from '../session/permissions.ts';
import { consolePollFor, readyForPolls } from './live-screens.ts';

export async function ready(db: TypedDb): Promise<boolean> {
  return await readyForPolls(db);
}

/** The racing logic's context for a call, reporting into sink. */
export async function racingFor({ db, settings, session }: Pick<RunContext, 'db' | 'settings' | 'session'>, sink: RacingContext['json']): Promise<RacingContext> {
  return { db, settings, replay: await Replay.load(db, session.homedir), json: sink };
}

const idOrNull = (v: unknown): string | number | null => (typeof v === 'string' || typeof v === 'number' ? v : null);

/** Start Racing on autopilot (domain/autopilot.ts); anyway starts a group whose racers aren't all checked in. */
export const raceAutopilot = action({
  name: 'race.autopilot',
  permission: Permission.ControlRace,
  ready,
  input: { anyway: field.bool(false) },
  async run(ctx, { anyway }) {
    const result = await startAutopilot(await racingFor(ctx, new ReplySink()), anyway);
    if (result.status !== 'stuck') ctx.log(anyway ? 'Started racing on autopilot (with racers not checked in)' : 'Started racing on autopilot');
    if (result.status === 'stuck') refuse('stuck', result.message, { status: result.status });
    return { status: result.status, ...(result.status === 'waiting' ? { wave: result.wave } : {}) };
  },
});

/** The coordinator's answer about a heat the bad-result guard held: keep it or rerun it. */
export const raceCheck = action({
  name: 'race.check',
  permission: Permission.ControlRace,
  ready,
  input: { answer: field.oneOf(['keep', 'rerun'], 'keep') },
  async run(ctx, { answer }) {
    const racing = await racingFor(ctx, new ReplySink());
    if (answer === 'rerun') {
      await rerunHeldHeat(racing);
      ctx.log('A held heat will run again');
      return {};
    }
    ctx.log('Kept a held heat\'s results');
    return { status: (await startAutopilot(racing)).status };
  },
});

/** Chooses the current heat (roundid, heat), and starts or stops racing (now_racing). */
export const heatSelect = action({
  name: 'heat.select',
  permission: Permission.ControlRace,
  ready,
  input: { roundid: field.optText(), heat: field.optText(), now_racing: field.json<boolean | number>() },
  async run(ctx, input) {
    const sink = new ReplySink();
    const racing = await racingFor(ctx, sink);
    const { db, settings } = racing;
    const failed = async (code: string, message: string) => refuse(code, message, await consolePollFor(ctx));
    if (input.roundid !== undefined || input.heat !== undefined) {
      await setRacingState(racing, 0);
      const current = await getRunningRound(db, settings);
      let heat: string | number | undefined;
      if (input.roundid !== undefined) {
        current.roundid = input.roundid;
        heat = 1;
      }
      if (input.heat !== undefined) heat = input.heat;
      if (!(await advanceHeat(racing, current, heat, 'json'))) {
        try { sink.reply(); } catch (err) { await failed((err as { code: string }).code, (err as Error).message); }
        await failed('nosuchheat', 'No such heat.');
      }
    }
    if (input.now_racing !== undefined) {
      const nowRacing = Boolean(input.now_racing);
      if (await setRacingState(racing, nowRacing)) {
        if (nowRacing) await maybeApplyRacingScene(db);
      } else if (input.roundid !== undefined) {
        await failed('cant_race', 'The first heat in this group has already been run.  Please choose a heat without results.');
      } else {
        await settings.set('refused-results', 0);
        await failed('cant_race', 'To start racing mode, there must be a valid current heat without results.');
      }
    }
    const now = await getRunningRound(db, settings);
    const current = await heatName(db, now.roundid, now.heat);
    if (input.now_racing !== undefined && !input.now_racing) ctx.log('Stopped racing', current);
    else if (input.now_racing !== undefined) ctx.log(input.roundid !== undefined ? `Started racing ${current}` : 'Started racing', current);
    else if (input.roundid !== undefined || input.heat !== undefined) ctx.log(`Chose ${current}`, current);
    return { ...sink.reply(), ...await consolePollFor(ctx) };
  },
});

/** Discards a heat's results (the current heat, or the last one run) and races it again. */
export const heatRerun = action({
  name: 'heat.rerun',
  permission: Permission.ControlRace,
  ready,
  input: { heat: field.oneOf(['current', 'last'], 'last') },
  async run(ctx, input) {
    const racing = await racingFor(ctx, new ReplySink());
    const { db, settings } = racing;
    let roundid: string | number | null;
    let heat: string | number | null;
    if (input.heat === 'current') {
      const current = await getRunningRound(db, settings);
      roundid = idOrNull(current.roundid);
      heat = idOrNull(current.heat);
    } else {
      const last = getLastHeat(settings);
      roundid = last[0] ?? null;
      heat = last[1] ?? null;
    }
    if ((await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND heat = :heat', { roundid, heat }) ?? 0) === 0) {
      refuse('nosuchheat', 'No such heat', await consolePollFor(ctx));
    }
    await setRacingState(racing, 0);
    await racing.replay.cancel();
    await setCurrentHeat(db, settings, roundid ?? '', heat ?? '');
    await racing.replay.start(await getRunningRound(db, settings));
    await captureLastHeatResults(db, settings, roundid ?? '', heat ?? '');
    await db.run('UPDATE RaceChart SET finishtime = NULL, finishplace = NULL, completed = NULL WHERE roundid = :roundid AND heat = :heat', { roundid, heat });
    ctx.log('Running the heat again', await heatName(db, roundid, heat));
    if (await setRacingState(racing, 1)) {
      await maybeApplyRacingScene(db);
      const ts = await TimerState.load(db, settings);
      if (ts.is(TIMER_STAGING) || ts.is(TIMER_RUNNING)) {
        ts.toState(TIMER_CONNECTED);
        await ts.write(false);
      }
    }
    return await consolePollFor(ctx);
  },
});

/** Puts back the results a rerun (or a discard) took away; keep_racing leaves racing as it was. */
export const heatReinstate = action({
  name: 'heat.reinstate',
  permission: Permission.ControlRace,
  ready,
  input: { keep_racing: field.bool(false) },
  async run(ctx, input) {
    const racing = await racingFor(ctx, new ReplySink());
    const { db, settings } = racing;
    const last = getLastHeat(settings);
    const roundid = last.shift() ?? null;
    const heat = last.shift() ?? null;
    const column = settings.boolean('use-points') ? 'finishplace' : 'finishtime';
    let lane = 1;
    for (const result of last) {
      // A lane with no result stays unraced, rather than finished with a blank time
      await db.run(
        result === ''
          ? `UPDATE RaceChart SET ${column} = NULL, completed = NULL WHERE roundid = :roundid AND heat = :heat AND lane = :lane`
          : `UPDATE RaceChart SET ${column} = :result, completed = :now`
            + ' WHERE roundid = :roundid AND heat = :heat AND lane = :lane',
        result === '' ? { roundid, heat, lane } : { result, roundid, heat, lane, now: sqlDateTime() },
      );
      lane++;
    }
    await clearLastHeat(db);
    ctx.log('Put back the heat\'s results', await heatName(db, roundid, heat));
    // Undoing a rerun stops racing, so the heat can be looked at first
    if (!input.keep_racing) await setRacingState(racing, 0);
    return await consolePollFor(ctx);
  },
});

/** Results entered by hand: lane<n>=<time> or place<n>=<place>, for roundid and heat. */
export const resultWrite = action({
  name: 'result.write',
  permission: Permission.ControlRace,
  ready,
  input: {},
  async run(ctx) {
    const racing = await racingFor(ctx, new ReplySink());
    const { db, settings } = racing;
    const sent = new Map(ctx.raw);
    let refusal: [string, string] | undefined;
    if (!await writeHeatResults(db, settings, sent, parseHeatResults(sent, settings.laneCount()), (code, message) => { refusal = [code, message]; })) {
      refuse(...(refusal ?? ['not-written', 'The results could not be written.']));
    }
    const lanes = [...sent].filter(([k, v]) => /^(lane|place)\d+$/.test(k) && v !== '')
      .map(([k, v]) => (k.startsWith('lane') ? `lane ${k.slice(4)}: ${v} s` : `lane ${k.slice(5)}: place ${v}`));
    ctx.log(`Entered results by hand: ${lanes.join(', ')}`, await heatName(db, sent.get('roundid'), sent.get('heat')));
    if (getRacingState(settings)) await advanceHeat(racing, await getRunningRound(db, settings), 'next', false);
    return await consolePollFor(ctx);
  },
});

/** Clears results: roundid "all", a round, or "current" (the default); heat a heat or "current". keep: Undo can put one heat back. */
export const resultDelete = action({
  name: 'result.delete',
  permission: Permission.ControlRace,
  ready,
  input: { roundid: field.textOr('current'), heat: field.optText(), keep: field.bool(false) },
  async run(ctx, input) {
    const { db, settings } = ctx;
    const params: Record<string, SqlValue> = {};
    let where = '';
    if (input.roundid !== 'all') {
      const current = await getRunningRound(db, settings);
      params.roundid = input.roundid === 'current' ? idOrNull(current.roundid) : input.roundid;
      where = ' WHERE roundid = :roundid';
      if (input.heat !== undefined) {
        params.heat = input.heat === 'current' ? idOrNull(current.heat) : input.heat;
        where += ' AND heat = :heat';
      }
    }
    if (input.keep && 'heat' in params && params.roundid !== null && params.heat !== null) {
      await captureLastHeatResults(db, settings, params.roundid as string | number, params.heat as string | number);
    }
    await db.run(`UPDATE RaceChart SET finishtime = NULL, finishplace = NULL, completed = NULL${where}`, params);
    const which = await heatName(db, params.roundid, params.heat);
    ctx.log(input.roundid === 'all' ? 'Cleared every result' : 'heat' in params ? 'Cleared the heat\'s results' : `Cleared the results of ${which}`, 'heat' in params ? which : '');
    return await consolePollFor(ctx);
  },
});

export const heatControlCalls = [
  raceAutopilot, raceCheck, heatSelect, heatRerun, heatReinstate, resultWrite, resultDelete,
] as const;
