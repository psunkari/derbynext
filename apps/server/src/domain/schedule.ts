// Typed domain logic and repository for DerbyNet heat scheduling:
//   - rough schedule from per-lane-count generator tables
//   - ordered schedule (even race counts, no back-to-back runs)
//   - simple rotation schedule
//   - unused-lane spreading, roster reading, chart writing, master heat assignment

import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import generatorsJson from '../derbynet/schedule-generators.json' with { type: 'json' };

type Heat = number[];
interface SchedulerData {
  generators: number[][];
  permutation_sets: (number[] | Record<string, number>)[][];
}

const GENERATORS = generatorsJson as unknown as Record<string, Record<string, SchedulerData> | []>;

/** Where the scheduler reports into the response (json_out / json_failure). */
export interface ScheduleOutput {
  set(key: string, value: unknown): void;
  failure(code: string, description: string): void;
}

export const SQL_DEPARTED = (roundidExpr: string): string =>
  'FROM RaceChart'
  + '         WHERE roundid = ' + roundidExpr
  + '         AND (finishtime IS NULL'
  + '          AND finishplace IS NULL)'
  + '         AND NOT EXISTS(SELECT 1 FROM Roster'
  + '                                 JOIN RegistrationInfo'
  + '                                 USING (racerid)'
  + '                        WHERE passedinspection <> 0'
  + '                          AND racerid = RaceChart.racerid'
  + '                          AND roundid = RaceChart.roundid)';

export async function departedRacerIds(db: TypedDb, roundid: number): Promise<number[]> {
  return (await db
    .all<{ racerid: number }>(`SELECT DISTINCT racerid ${SQL_DEPARTED(':roundid')}`, { roundid }))
    .map((r) => r.racerid);
}

function getSchedulerData(nlanes: number, ncars: number, maxRunsPerCar: number): SchedulerData {
  if (maxRunsPerCar !== 0) {
    return { generators: [Array.from({ length: nlanes - 1 }, () => 1)], permutation_sets: [] };
  }
  if (nlanes === 1) return { generators: [[], [], [], [], [], []], permutation_sets: [] };
  const byCars = GENERATORS[String(nlanes)];
  const data = byCars && !Array.isArray(byCars) ? byCars[String(ncars)] : undefined;
  // PHP fails with a TypeError here (count(null)) for lane/car counts it has no table for.
  if (!data) throw new Error(`No schedule generators for ${nlanes} lanes and ${ncars} cars`);
  return data;
}

function applyGenerator(gen: number[], nlanes: number, ncars: number, heats: Heat[]): void {
  for (let h = 0; h < ncars; ++h) {
    const heat = [h];
    for (let lane = 1; lane < nlanes; ++lane) heat.push((heat[lane - 1] + gen[lane - 1]) % ncars);
    heats.push(heat);
  }
}

function applyPermutation(
  permutation: number[] | Record<string, number>,
  begin: number,
  end: number,
  heats: Heat[],
): void {
  for (let i = begin; i < end; ++i) {
    heats.push(heats[i].map((car) => (permutation as Record<number, number>)[car]));
  }
}

function makeRoughSchedule(
  nlanes: number,
  ncars: number,
  nTimesPerLane: number,
  maxRunsPerCar: number,
  out: ScheduleOutput,
): Heat[] {
  const data = getSchedulerData(nlanes, ncars, maxRunsPerCar);
  const generators = data.generators;
  const heats: Heat[] = [];
  let remaining = nTimesPerLane;
  for (let gi = 0; gi < generators.length && remaining > 0; ++gi) {
    applyGenerator(generators[gi], nlanes, ncars, heats);
    --remaining;
  }
  if (remaining > 0) {
    const psets = data.permutation_sets;
    let k = 0;
    let progress = true;
    while (remaining > 0 && progress) {
      progress = false;
      for (let gi = 0; remaining > 0 && gi < generators.length && gi < psets.length; ++gi) {
        if (k < psets[gi].length) {
          applyPermutation(psets[gi][k], gi * ncars, (gi + 1) * ncars, heats);
          --remaining;
          progress = true;
        }
      }
      ++k;
    }
  }
  if (remaining > 0) {
    out.failure('cant-fulfill', "Can't fulfill");
    return [];
  }
  return heats;
}

const RACE_COUNT_WEIGHT = 10;
const CONSECUTIVE_WEIGHT = 1000;
const REPEAT_WEIGHT = 1000;

function rateRaceCounts(next: Heat, nPrevHeats: number, appearances: number[]): number {
  const newAppearances = appearances.slice();
  for (const car of next) ++newAppearances[car];
  const target = ((nPrevHeats + 1) * next.length) / appearances.length;
  let dev = 0;
  for (const app of newAppearances) dev += (app - target) * (app - target);
  return dev * RACE_COUNT_WEIGHT;
}

function rateConsecutive(prev: Heat, next: Heat): number {
  let result = 0;
  for (let lane = 0; lane < next.length; ++lane) {
    for (let prevLane = 0; prevLane < prev.length; ++prevLane) {
      if (prev[prevLane] === next[lane]) {
        result += CONSECUTIVE_WEIGHT;
        if (lane === prevLane) result += REPEAT_WEIGHT;
      }
    }
  }
  return result;
}

export function makeOrderedScheduleForTest(
  nlanes: number,
  ncars: number,
  nTimesPerLane: number,
  maxRunsPerCar: number,
  out: ScheduleOutput,
): Heat[] {
  return makeOrderedSchedule(nlanes, ncars, nTimesPerLane, maxRunsPerCar, out);
}

export function makeRotationScheduleForTest(
  nlanes: number,
  ncars: number,
  nTimesPerLane: number,
  out: ScheduleOutput,
): Heat[] {
  return makeRotationSchedule(nlanes, ncars, nTimesPerLane, out);
}

function makeOrderedSchedule(
  nlanes: number,
  ncars: number,
  nTimesPerLane: number,
  maxRunsPerCar: number,
  out: ScheduleOutput,
): Heat[] {
  const rough: (Heat | null)[] = makeRoughSchedule(nlanes, ncars, nTimesPerLane, maxRunsPerCar, out);
  if (rough.length === 0) return [];
  const appearances = Array.from({ length: ncars }, () => 0);
  const ordered: Heat[] = [];
  let prev: Heat = [];
  for (let round = 0; round < nTimesPerLane; ++round) {
    for (let carIndex = 0; carIndex < ncars; ++carIndex) {
      let bestIndex = rough.length - 1;
      let bestScore = 10000;
      for (let i = 0; i < rough.length; ++i) {
        const candidate = rough[i];
        // PHP: if ($rough[$i]) -- used heats are NULL; an empty heat is also skipped
        if (candidate && candidate.length > 0) {
          let score = rateRaceCounts(candidate, ordered.length, appearances);
          if (ordered.length > 0) score += rateConsecutive(prev, candidate);
          if (score < bestScore - 0.00001) {
            bestScore = score;
            bestIndex = i;
          }
        }
      }
      prev = rough[bestIndex] as Heat;
      rough[bestIndex] = null;
      for (const car of prev ?? []) {
        ++appearances[car];
        if (maxRunsPerCar > 0 && appearances[car] > maxRunsPerCar) return ordered;
      }
      ordered.push(prev);
    }
  }
  return ordered;
}

function makeRotationSchedule(
  nlanes: number,
  ncars: number,
  nTimesPerLane: number,
  out: ScheduleOutput,
): Heat[] {
  const heats: Heat[] = [];
  let nheats: number | null = null;
  for (let repeat = 0; repeat < nTimesPerLane; ++repeat) {
    nheats = ncars;
    for (let pole = 0; pole < nheats; ++pole) {
      const heat: Heat = [];
      for (let lane = 0; lane < nlanes; ++lane) heat.push((pole + lane) % nheats);
      heats.push(heat);
    }
  }
  out.set('nheats', nheats);
  out.set('ncars', ncars);
  out.set('heats', heats);
  return heats;
}

function spreadAcrossUnusedLanes(settings: Settings, chart: (number | null)[][]): (number | null)[][] {
  const mask = settings.integer('unused-lane-mask', 0);
  if (mask === 0) return chart;
  return chart.map((narrow) => {
    let p = 0;
    const wide: (number | null)[] = [];
    for (const racer of narrow) {
      while ((mask & (1 << p)) !== 0) {
        wide.push(null);
        ++p;
      }
      wide.push(racer);
      ++p;
    }
    return wide;
  });
}

export function countOneBits(n: number): number {
  let bits = 0;
  while (n !== 0) {
    if ((n & 1) !== 0) ++bits;
    n = n >> 1;
  }
  return bits;
}

export async function resultsExist(db: TypedDb, roundid: number | string | null): Promise<boolean> {
  if (roundid === null) return false;
  return (
    await db.value<number>(
      'SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid'
      + ' AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)',
      { roundid },
    ) ?? 0
  ) !== 0;
}

async function readRoster(db: TypedDb, roundid: number | string | null, byCarNumber: boolean): Promise<(number | null)[]> {
  if (roundid === null) return [];
  return (await db
    .all<{ rosterid: number; racerid: number }>(
      'SELECT rosterid, Roster.racerid FROM Roster INNER JOIN RegistrationInfo'
      + ' ON Roster.racerid = RegistrationInfo.racerid WHERE roundid = :roundid AND passedinspection = 1'
      + (byCarNumber ? ' ORDER BY carnumber, rosterid' : ' ORDER BY rosterid'),
      { roundid },
    ))
    .map((r) => r.racerid);
}

/**
 * DerbyNet interpolates the roundid into two SQL statements; a non-numeric
 * value makes PHP's query fail (and a crafted one could delete every heat).
 * Here it is bound as a parameter, and anything non-numeric is an error.
 */
function checkedRoundid(roundid: number | string | null): number {
  if (roundid === null || !/^\s*-?\d+\s*$/.test(String(roundid))) {
    throw new Error(`Invalid roundid ${JSON.stringify(roundid)}`);
  }
  return Number.parseInt(String(roundid).trim(), 10);
}

async function writeChart(db: TypedDb, roundid: number | string | null, heats: (number | null)[][]): Promise<void> {
  const rid = checkedRoundid(roundid);
  await db.run('DELETE FROM RaceChart WHERE roundid = :roundid', { roundid: rid });
  const classid = await db.value<number>('SELECT classid FROM Rounds WHERE roundid = :roundid', { roundid: rid }) ?? null;
  for (const [h, heat] of heats.entries()) {
    for (const [l, racerid] of heat.entries()) {
      if (racerid !== null && racerid !== 0) {
        await db.run(
          'INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, :heat, :lane, :racerid, :classid)',
          { roundid: rid, heat: h + 1, lane: l + 1, racerid, classid },
        );
      }
    }
  }
}

/** schedule_one_round(): false when fewer than two racers are checked in. */
export async function scheduleOneRound(
  db: TypedDb,
  settings: Settings,
  roundid: number | string | null,
  nlanes: number,
  nTimesPerLane: number,
  out: ScheduleOutput,
): Promise<boolean> {
  const rotation = settings.boolean('rotation-schedule');
  const roster = await readRoster(db, roundid, rotation);
  if (roster.length < 2) return false;
  while (roster.length < nlanes) roster.push(null); // byes
  const maxRunsPerCar = settings.integer('max-runs-per-car', 0);
  while ((roster.length * maxRunsPerCar) % nlanes !== 0) roster.push(null);
  const sched = rotation
    ? makeRotationSchedule(nlanes, roster.length, nTimesPerLane, out)
    : makeOrderedSchedule(nlanes, roster.length, nTimesPerLane, maxRunsPerCar, out);
  const chart = sched.map((heat) => (heat ?? []).map((index) => roster[index]));
  await writeChart(db, roundid, spreadAcrossUnusedLanes(settings, chart));
  return true;
}

/** assign_master_heats(): number unraced heats across classes, round level by round level. */
export async function assignMasterHeats(db: TypedDb): Promise<void> {
  const maxRoundLevel = await db.value<number>('SELECT MAX(round) FROM Rounds') ?? 1;
  let masterheat =
    1
    + (await db.value<number>(
      'SELECT MAX(masterheat) FROM RaceChart WHERE finishtime IS NOT NULL OR finishplace IS NOT NULL',
    ) ?? 0);
  for (let level = 1; level <= maxRoundLevel; ++level) {
    const allHeats = new Map<number, { roundid: number; heats: number[] }>();
    for (const row of await db.all<{ roundid: number; heat: number }>(
      'SELECT DISTINCT roundid, heat FROM RaceChart WHERE roundid IN'
      + ' (SELECT roundid FROM Rounds WHERE round = :round)'
      + ' AND finishtime IS NULL AND finishplace IS NULL ORDER BY roundid, heat',
      { round: level },
    )) {
      let entry = allHeats.get(row.roundid);
      if (!entry) {
        entry = { roundid: row.roundid, heats: [] };
        allHeats.set(row.roundid, entry);
      }
      entry.heats.push(row.heat);
    }
    if (allHeats.size === 0) continue;
    const minCount = Math.min(...[...allHeats.values()].map((x) => x.heats.length));
    const weights = new Map([...allHeats].map(([k, x]) => [k, phpRound(x.heats.length / minCount)]));
    let flag = true;
    while (flag) {
      flag = false;
      for (const [key, entry] of allHeats) {
        const weight = weights.get(key)!;
        const left = entry.heats.length;
        for (let c = 0; c < Math.min(weight, left); ++c) {
          const heat = entry.heats.shift()!;
          await db.run('UPDATE RaceChart SET masterheat = :masterheat WHERE roundid = :roundid AND heat = :heat', {
            masterheat,
            roundid: entry.roundid,
            heat,
          });
          flag = true;
          ++masterheat;
        }
      }
    }
  }
}

/** PHP round(): half away from zero. */
export function phpRound(x: number): number {
  return Math.sign(x) * Math.round(Math.abs(x));
}

const SQL_UNSCHEDULED = (roundidExpr: string): string => 'FROM Roster'
  + '    INNER JOIN RegistrationInfo'
  + '    ON Roster.racerid = RegistrationInfo.racerid'
  + '   WHERE Roster.roundid = ' + roundidExpr
  + '      AND RegistrationInfo.passedinspection <> 0'
  + '      AND NOT EXISTS(SELECT 1 FROM RaceChart'
  + '        WHERE RaceChart.roundid = Roster.roundid'
  + '          AND RaceChart.racerid = Roster.racerid)';

/** heats x lanes of racerids (null for an empty lane). */
export async function jsonSchedule(db: TypedDb, settings: Settings, roundid: number | string | boolean | null | undefined): Promise<unknown[]> {
  const rParam = roundid === undefined || roundid === null ? null
    : typeof roundid === 'boolean' ? (roundid ? 1 : 0) : roundid;
  const nlanes = settings.laneCount();
  const chart: Map<number, unknown>[] = [];
  for (const row of await db.all<{ heat: number; lane: number; racerid: number }>(
    'SELECT heat, lane, racerid FROM RaceChart WHERE roundid = :roundid ORDER BY heat, lane',
    { roundid: rParam },
  )) {
    while (row.heat > chart.length) {
      chart.push(new Map(Array.from({ length: nlanes }, (_, i) => [i, null])));
    }
    chart[row.heat - 1].set(row.lane - 1, Number(row.racerid) || 0);
  }
  return chart.map((m) => {
    const keys = [...m.keys()];
    return keys.every((k, i) => k === i) ? [...m.values()] : new Map([...m].map(([k, v]) => [String(k), v]));
  });
}

export async function jsonCurrentReschedule(db: TypedDb, roundid: number | string | boolean | null | undefined): Promise<boolean> {
  const rParam = roundid === undefined || roundid === null ? null
    : typeof roundid === 'boolean' ? (roundid ? 1 : 0) : roundid;
  const unsched = await db.value<number>('SELECT COUNT(*) ' + SQL_UNSCHEDULED(':roundid'), { roundid: rParam }) ?? 0;
  const departed = await db.value<number>('SELECT COUNT(DISTINCT racerid) ' + SQL_DEPARTED(':roundid'), { roundid: rParam }) ?? 0;
  return unsched > 0 || departed > 0;
}
