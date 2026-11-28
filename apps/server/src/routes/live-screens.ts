// Polls the race-day screens make every couple of seconds:
//   query.poll.coordinator, query.poll, query.poll.results, query.poll.kiosk

import { field, query, refuse, type RunContext } from '../calls/define.ts';
import { hosted } from '../db/race-db.ts';
import { currentSchema } from '../db/schema.ts';
import type { Settings } from '../db/settings.ts';
import { sqlDateTime, type TypedDb } from '../db/typed-db.ts';
import { TIMER_TEST_ROUNDID } from '../db/types.ts';
import { aggregateClasses, groupFormationRule, jsonAllClasses, jsonPartitions, nonracingAggregateClassids, useSubgroups } from '../domain/groups.ts';
import { kioskPage, maybeApplyPlaylistScene } from '../domain/kiosks.ts';
import { Photos, type PhotoRender } from '../domain/photos.ts';
import { jsonAllRounds } from '../domain/playlist.ts';
import { nextCarNumbers } from '../domain/racers.ts';
import {
  bestTimes,
  finishtimeFormat,
  formatFinishTime,
  FULL_NAME,
  asId,
  getNextHeat,
  getRunningRound,
  jsonCurrentHeat,
  jsonCurrentRacers,
  jsonHeatResults,
  jsonLastHeat,
  jsonOndeck,
  ordinal,
  scheduleSignature,
} from '../domain/racing.ts';
import { jsonReplay } from '../domain/replay.ts';
import { jsonCurrentReschedule, jsonSchedule } from '../domain/schedule.ts';
import { jsonTimerState, TimerState, timerTestRecordedResults } from '../domain/timer.ts';
import { JsonFloat } from '../http/wire-json.ts';
import { Permission } from '../session/permissions.ts';

/** Current schema, and the Playlist table created on first use. */
export async function readyForPolls(db: TypedDb): Promise<boolean> {
  return await currentSchema(db);
}

export async function coordinatorPoll(db: TypedDb, settings: Settings, roundid: string, heat: string): Promise<Record<string, unknown>> {
  const out = new Map<string, unknown>();
  const now = await getRunningRound(db, settings);
  out.set('current-heat', await jsonCurrentHeat(db, now));
  out.set('racers', await jsonCurrentRacers(db, settings, now, FULL_NAME));
  out.set('timer-state', await jsonTimerState(db));
  out.set('replay-state', await jsonReplay(db));
  out.set('last-heat', jsonLastHeat(settings));
  out.set('refused-results', settings.integer('refused-results', 0));
  out.set('heat-results', await jsonHeatResults(db, settings, roundid, heat));
  out.set('classes', await jsonAllClasses(db));
  out.set('rounds', await jsonAllRounds(db, now));

  const nonracing = await nonracingAggregateClassids(db);
  const ready: Record<string, unknown>[] = [];
  const readyIds: number[] = [];
  let repeat: boolean;
  do {
    repeat = false;
    for (const agg of await aggregateClasses(db)) {
      if (nonracing.includes(agg.classid) && !readyIds.includes(agg.classid)) {
        let readyToPopulate = true;
        for (const classid of agg.constituents) {
          const cid = Number(classid);
          if (!readyIds.includes(cid)
              && (await db.value<number>(
                'SELECT COUNT(*) FROM RaceChart JOIN Rounds ON RaceChart.roundid = Rounds.roundid'
                + " WHERE Rounds.classid = :classid AND (completed IS NULL OR completed = '')",
                { classid: cid },
              ) ?? 0) > 0) {
            readyToPopulate = false;
            break;
          }
        }
        if (readyToPopulate) {
          readyIds.push(agg.classid);
          ready.push({ classid: agg.classid, 'by-subgroup': agg.rankids.length > 0, class: agg.class });
          repeat = true;
        }
      }
    }
  } while (repeat);
  out.set('ready-aggregate', ready);
  return Object.fromEntries(out);
}

/** The coordinator poll for an action's reply; the heat shown comes from the address (?roundid=&heat=). */
export async function consolePollFor({ db, settings, req }: Pick<RunContext, 'db' | 'settings' | 'req'>): Promise<Record<string, unknown>> {
  const get = new URL(req.url ?? '/', 'http://x').searchParams;
  return await coordinatorPoll(db, settings, get.get('roundid') ?? '0', get.get('heat') ?? '1');
}

/** Everything the Race Console shows. */
export const pollCoordinator = query({
  name: 'poll.coordinator',
  permission: Permission.ControlRace | Permission.SetUp,
  ready: readyForPolls,
  input: { roundid: field.textOr('0'), heat: field.textOr('1') },
  run: async ({ db, settings }, input) => await coordinatorPoll(db, settings, input.roundid, input.heat),
});

/** The parts of the race a page asks for (values: a comma-separated list of what it wants). */
export const poll = query({
  name: 'poll',
  permission: Permission.ViewRaceResults,
  ready: readyForPolls,
  input: {
    values: field.textOr(''),
    roundid: field.textOr('0'),
    heat: field.textOr('1'),
    'row-height': field.int(0),
    'head-size': field.optText(),
    'car-size': field.optText(),
    repo: field.optText(),
  },
  async run({ db, settings, session }, input) {
    const out = new Map<string, unknown>();
    const now = await getRunningRound(db, settings);
    const photos = await Photos.load(db, session.cwd);
    const isTest = Number(now.roundid) === TIMER_TEST_ROUNDID;

    for (const key of (input.values).split(',')) {
      switch (key) {
        case 'best-times':
          out.set('best-times', await bestTimes(db));
          break;
        case 'car-numbers':
          out.set('car-numbers', await nextCarNumbers(db));
          break;
        case 'classes':
          out.set('classes', await jsonAllClasses(db));
          break;
        case 'current-heat':
          out.set('current-heat', await jsonCurrentHeat(db, now));
          break;
        case 'current-reschedule':
          out.set('current-reschedule', await jsonCurrentReschedule(db, now.roundid));
          break;
        case 'ondeck':
          out.set('ondeck', await jsonOndeck(db, settings, now, photos));
          break;
        case 'heat-results':
          out.set('heat-results', isTest
            ? (await timerTestRecordedResults(db)).results
            : await jsonHeatResults(db, settings, input.roundid, input.heat));
          break;
        case 'last-heat':
          out.set('last-heat', jsonLastHeat(settings));
          break;
        case 'partitions':
          out.set('partitions', await jsonPartitions(db));
          break;
        case 'precision':
          out.set('precision', finishtimeFormat(settings) === '%6.4f' ? 4 : 3);
          break;
        case 'race-structure': {
          out.set('use-subgroups', useSubgroups(settings));
          out.set('group-formation-rule', groupFormationRule(settings));
          const l = settings.labels();
          out.set('labels', {
            supergroup: [l.supergroup.singular, l.supergroup.plural],
            partition: [l.partition.singular, l.partition.plural],
            group: [l.group.singular, l.group.plural],
            subgroup: [l.subgroup.singular, l.subgroup.plural],
          });
          out.set('full-field-calc', settings.integer('full-field-calc', 0));
          break;
        }
        case 'racers': {
          if (isTest) {
            const racers: Record<string, unknown>[] = [];
            const nlanes = settings.laneCount();
            for (let lane = 1; lane <= nlanes; ++lane) racers.push({ lane });
            out.set('racers', racers);
            break;
          }
          let render: PhotoRender | undefined;
          let render2: PhotoRender | undefined;
          const rowHeight = input['row-height'];
          if (input['head-size'] !== undefined) {
            render = photos.head().lookupOrAny(input['head-size']);
            if (input['car-size'] !== undefined) render2 = photos.car().lookupOrAny(input['car-size']);
          } else if (rowHeight > 0) {
            const which = input.repo !== undefined ? (photos.repository(input.repo) ? input.repo : '0') : await photos.photosOnNowRacing();
            const repo = which !== '' && which !== '0' ? photos.repository(which) : undefined;
            if (repo) render = repo.lookupOrAny(`${2 * rowHeight}x${rowHeight}`);
          }
          out.set('racers', await jsonCurrentRacers(db, settings, now, settings.integer('name-style', FULL_NAME), render, render2));
          break;
        }
        case 'replay-state':
          out.set('replay-state', await jsonReplay(db));
          break;
        case 'rounds':
          out.set('rounds', await jsonAllRounds(db, now));
          break;
        case 'schedule':
          out.set('schedule', await jsonSchedule(db, settings, now.roundid));
          break;
        case 'timer-state':
          out.set('timer-state', await jsonTimerState(db));
          break;
        case 'timer-trouble':
          if (settings.boolean('warn-no-timer', true) && (await TimerState.load(db, settings)).troubled()) {
            out.set('timer-trouble', true);
          }
          break;
        default:
          // Unknown keys produce nothing
      }
    }
    return Object.fromEntries(out);
  },
});

/** Results of the round asked for (or the one racing) and of heats run in the last five minutes. */
export const pollResults = query({
  name: 'poll.results',
  permission: Permission.ViewRaceResults,
  ready: readyForPolls,
  input: { roundid: field.optInt(), details: field.bool(false) },
  async run({ db, settings, session }, input) {
    const out = new Map<string, unknown>();
    const now = await getRunningRound(db, settings);
    const roundid = input.roundid ?? asId(now.roundid);
    const withDetails = input.details;
    out.set('schedule-signature', await scheduleSignature(db));
    const usePoints = settings.boolean('use-points');
    const timeFormat = 'x' + finishtimeFormat(settings);
    const rows = await db.all<{
      resultid: number;
      roundid: number;
      heat: number;
      lane: number;
      racerid: number;
      finishtime: number | null;
      finishplace: number | null;
      completed: string | null;
    }>(
      'SELECT resultid, Rounds.roundid, heat, lane, racerid, finishtime, finishplace, completed'
      + ' FROM Rounds INNER JOIN RaceChart ON RaceChart.roundid = Rounds.roundid'
      + ' WHERE RaceChart.roundid = :roundid OR completed > :since ORDER BY resultid',
      { roundid, since: sqlDateTime(new Date(Date.now() - 300_000), session.timezone) },
    );
    out.set('results', rows.map((row) => {
      let val: unknown;
      if (row.finishtime === null && row.finishplace === null) val = '--';
      else if (usePoints) val = ordinal(row.finishplace ?? 0);
      else val = formatFinishTime(timeFormat, row.finishtime ?? 0);
      if (!withDetails) return { resultid: row.resultid, outcome: val };
      return { ...row, finishtime: row.finishtime === null ? null : new JsonFloat(row.finishtime), outcome: val };
    }));
    out.set('current-heat', await jsonCurrentHeat(db, now));
    const next = await getNextHeat(db, now, 'next');
    if (next !== false) out.set('next-heat', { roundid: asId(next.roundid), heat: asId(next.heat) });
    return Object.fromEntries(out);
  },
});

/** What the screen at this address should show (a screen's own poll). */
export const pollKiosk = query({
  name: 'poll.kiosk',
  ready: currentSchema,
  input: { address: field.optText() },
  async run({ db, hasPermission }, { address }) {
    if (hosted() && !hasPermission(Permission.PresentAwards | Permission.ViewRaceResults)) {
      refuse('notauthorized', 'Not authorized', {}, 403);
    }
    await maybeApplyPlaylistScene(db);
    return { 'kiosk-setting': address !== undefined ? await kioskPage(db, address) : null };
  },
});

export const liveScreenCalls = [pollCoordinator, poll, pollResults, pollKiosk] as const;
