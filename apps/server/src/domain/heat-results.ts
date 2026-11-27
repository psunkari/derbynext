// Typed domain logic and repository for heat results, timer-test results,
// and last-heat capture/restore.

import type { Settings } from '../db/settings.ts';
import { sqlDateTime, type TypedDb } from '../db/typed-db.ts';
import { TIMER_TEST_ROUNDID, type RunningRound } from '../db/types.ts';
import { toIntOrZero } from './racers.ts';
import { getRunningRound } from './racing.ts';

export interface LaneResult {
  time?: string;
  place?: string;
}

/** parse_heat_results($nlanes) from the posted fields lane1=, place1=, ... */
export function parseHeatResults(post: Map<string, string>, nlanes: number): LaneResult[] {
  const results: LaneResult[] = Array.from({ length: nlanes }, () => ({}));
  for (const [key, value] of post) {
    if (key.startsWith('lane')) {
      const lane = toIntOrZero(key.slice(4));
      if (lane > 0 && lane <= nlanes) results[lane - 1].time = value;
    } else if (key.startsWith('place')) {
      const lane = toIntOrZero(key.slice(5));
      if (lane > 0 && lane <= nlanes) results[lane - 1].place = value;
    }
  }
  return results;
}

export function isAllZeroes(results: LaneResult[]): boolean {
  for (const r of results) {
    if (r.time === undefined) return false;
    if (/[^0.]/.test(r.time)) return false;
  }
  return true;
}

async function recordLastHeat(settings: Settings, roundid: number | string, heat: number | string): Promise<void> {
  await settings.set('last_heat', `${roundid}#${heat}`);
}

async function timerTestRecord(
  db: TypedDb,
  settings: Settings,
  heat: number | string,
  results: LaneResult[],
): Promise<void> {
  await settings.removeStartingWith('tt-lane', 'tt-place');
  await settings.set('tt-results-heat', heat);
  for (const [lane0, value] of results.entries()) {
    if (value.time !== undefined) await settings.set(`tt-lane${lane0 + 1}`, value.time);
    if (value.place !== undefined) await settings.set(`tt-place${lane0 + 1}`, value.place);
  }
}

function matchesPostedOrWildcard(posted: string | undefined, expected: RunningRound['roundid']): boolean {
  if (posted === undefined) return true;
  if (posted === '') return String(expected ?? '') === '';
  const n = Number(posted);
  if (!Number.isNaN(n)) return n === 0 || n === Number(expected);
  return posted === String(expected ?? '');
}

interface LaneTimes {
  resultid: number;
  lane: number;
  finishtime: number | string | null;
  finishplace: number | string | null;
}

/**
 * write_heat_results($results). `post` is $_POST (for the roundid/heat
 * cross-check); `refuse` hears why results weren't written.
 */
export async function writeHeatResults(
  db: TypedDb,
  settings: Settings,
  post: Map<string, string>,
  results: LaneResult[],
  refuse: (code: string, message: string) => void,
): Promise<boolean> {
  const current = await getRunningRound(db, settings);
  const roundid = current.roundid;
  const heat = current.heat;

  if (Number(roundid) === TIMER_TEST_ROUNDID) {
    await timerTestRecord(db, settings, typeof heat === 'number' || typeof heat === 'string' ? heat : '', results);
    return true;
  }
  if (!roundid || roundid === '0' || Number(roundid) < 0) {
    refuse('nocurrentround', 'No currently-racing round is available!');
    return false;
  }

  const postedRound = post.get('roundid');
  const postedHeat = post.get('heat');
  if (!matchesPostedOrWildcard(postedRound, roundid) || !matchesPostedOrWildcard(postedHeat, heat)) {
    refuse('wrong-heat', `Expecting heat results for roundid ${String(roundid)} and heat ${String(heat ?? '')}`);
    return false;
  }

  const all: LaneTimes[] = [];
  let allTimesPosted = true;
  let allPlacesPosted = true;
  const rParam = typeof roundid === 'boolean' ? (roundid ? 1 : 0) : roundid;
  const hParam = heat === undefined || heat === null ? null : typeof heat === 'boolean' ? (heat ? 1 : 0) : heat;
  const rows = await db.all<{
    resultid: number;
    lane: number;
    finishtime: number | string | null;
    finishplace: number | string | null;
    completed: string | null;
  }>(
    'SELECT resultid, lane, finishtime, finishplace, completed FROM RaceChart'
    + ' WHERE roundid = :roundid AND heat = :heat ORDER BY lane',
    { roundid: rParam, heat: hParam },
  );
  for (const row of rows) {
    const entry: LaneTimes = {
      resultid: row.resultid,
      lane: row.lane,
      finishtime: row.finishtime,
      finishplace: row.finishplace,
    };
    all.push(entry);
    const posted = results[row.lane - 1];
    // PHP: isset(posted.time) && !empty(posted.time) treats "" and "0" as empty.
    if (posted && posted.time !== undefined && posted.time !== '' && posted.time !== '0') {
      entry.finishtime = posted.time;
    } else {
      allTimesPosted = false;
    }
    if (posted && posted.place !== undefined && posted.place !== '' && posted.place !== '0') {
      entry.finishplace = posted.place;
    } else {
      allPlacesPosted = false;
    }
  }

  if (!allPlacesPosted && allTimesPosted) {
    // PHP compare(a, b) treats null as 0 in finishtime sort order.
    all.sort((a, b) => Number(a.finishtime ?? 0) - Number(b.finishtime ?? 0));
    let place = 1;
    for (let p = 0; p < all.length; ++p) {
      if (all[p].finishtime === undefined || all[p].finishtime === null) continue;
      all[p].finishplace = place;
      if (p + 1 < all.length && Number(all[p].finishtime) === Number(all[p + 1].finishtime)) {
        // tie: the next car gets the same place
      } else {
        place = p + 2;
      }
    }
  }

  for (const content of all) {
    await db.run(
      'UPDATE RaceChart SET finishtime = :time, finishplace = :place, completed = :now'
      + ' WHERE resultid = :resultid',
      { time: content.finishtime, place: content.finishplace, resultid: content.resultid, now: sqlDateTime() },
    );
  }

  await recordLastHeat(
    settings,
    typeof roundid === 'number' || typeof roundid === 'string' ? roundid : String(roundid),
    typeof heat === 'number' || typeof heat === 'string' ? heat : String(heat ?? ''),
  );
  return true;
}

/** get_last_heat(): [roundid, heat, ...saved results] from RaceInfo 'last_heat'. */
export function getLastHeat(settings: Settings): string[] {
  return (settings.get('last_heat') ?? '').split('#');
}

export async function clearLastHeat(db: TypedDb): Promise<void> {
  await db.exec("DELETE FROM RaceInfo WHERE itemkey = 'last_heat'");
}

/** capture_last_heat_results(): save a heat's results before discarding them, so they can be reinstated. */
export async function captureLastHeatResults(
  db: TypedDb,
  settings: Settings,
  roundid: number | string,
  heat: number | string,
): Promise<void> {
  const column = settings.boolean('use-points') ? 'finishplace' : 'finishtime';
  const lastHeat: string[] = [String(roundid), String(heat)];
  let lane = 0;
  for (const row of await db.all<{ lane: number; result: number | string | null }>(
    `SELECT lane, ${column} AS result FROM RaceChart WHERE roundid = :roundid AND heat = :heat ORDER BY lane`,
    { roundid, heat },
  )) {
    while (lane + 1 < row.lane) {
      lastHeat.push('');
      lane++;
    }
    lastHeat.push(row.result === null || row.result === undefined ? '' : String(row.result));
    lane++;
  }
  await settings.set('last_heat', lastHeat.join('#'));
}
