// Racing on autopilot (DerbyNext): one Start Racing button runs the whole
// race. It uses DerbyNet's playlist ("racing order"): made from the plan's
// groups if there's none, each group scheduled when its turn comes (with
// the racers checked in by then), and racing carries on into the next
// group by itself.
//
// Waves: a group whose racers aren't all checked in isn't started on its
// own. Racing stops and the Race Console asks, e.g. "Tigers: 8 of 10
// checked in. Start Tigers?" (derbynext-waiting holds the group's classid).

import type { Settings } from '../db/settings.ts';
import { tableExists } from '../db/typed-db.ts';
import type { TypedDb } from '../db/typed-db.ts';
import type { PlaylistRow } from './playlist.ts';
import { readPlan } from './plan.ts';
import type { RacingContext } from './racing.ts';
import { getRunningRound, racingStateAllowed, setCurrentHeat, setRacingState, startPlaylistEntry } from './racing.ts';
import { captureLastHeatResults } from './heat-results.ts';

export function autopilotOn(settings: Settings): boolean {
  return settings.boolean('derbynext-autopilot');
}

export interface Wave {
  classid: number;
  group: string;
  checkedIn: number;
  total: number;
}

/** How many of a group's racers have checked in (a group made of other groups, like finals, is always ready). */
export async function waveFor(db: TypedDb, classid: number): Promise<Wave> {
  const row = await db.one<{ class: string; constituents: string | null }>(
    'SELECT class, constituents FROM Classes WHERE classid = :classid', { classid });
  const aggregate = Boolean(row?.constituents);
  const counts = aggregate ? { total: 1, passed: 1 } : await db.one<{ total: number; passed: number }>(
    'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN passedinspection <> 0 THEN 1 ELSE 0 END), 0) AS passed'
    + ' FROM RegistrationInfo WHERE classid = :classid AND COALESCE(exclude, 0) >= 0', { classid }) ?? { total: 0, passed: 0 };
  return { classid, group: row?.class ?? '', checkedIn: Number(counts.passed), total: Number(counts.total) };
}

/** The group the race is waiting on, if any. */
export async function waitingWave(db: TypedDb, settings: Settings): Promise<Wave | null> {
  const classid = settings.integer('derbynext-waiting', 0);
  return classid > 0 ? await waveFor(db, classid) : null;
}

/** Makes the racing order from the plan's groups (in plan order) when there isn't one. */
export async function playlistFromPlan(db: TypedDb, settings: Settings): Promise<number> {
  if (!await tableExists(db, 'Playlist')) return 0;
  if ((await db.value<number>('SELECT COUNT(*) FROM Playlist') ?? 0) > 0) return 0;
  const runs = (await readPlan(db, settings)).runsPerLane;
  const classes = await db.all<{ classid: number }>(
    "SELECT classid FROM Classes WHERE COALESCE(constituents, '') = '' ORDER BY sortorder, classid");
  for (const [i, c] of classes.entries()) {
    await db.run(
      'INSERT INTO Playlist (seq, classid, round, bucket_limit, bucketed, n_times_per_lane, sceneid_at_finish, continue_racing)'
      + ' VALUES (:seq, :classid, 1, 0, 0, :runs, 0, 1)', { seq: i + 1, classid: c.classid, runs });
  }
  return classes.length;
}

/** The racing order's entries not yet raced to the end, in order (as DerbyNet's firstPlaylistEntry, but all of them). */
export async function unfinishedEntries(db: TypedDb): Promise<PlaylistRow[]> {
  if (!await tableExists(db, 'Playlist')) return [];
  return await db.all<PlaylistRow>(
    'SELECT roundid, Playlist.* FROM Playlist LEFT OUTER JOIN Rounds USING (classid, round)'
    + ' WHERE (roundid IS NULL'
    + '   OR NOT EXISTS(SELECT 1 FROM RaceChart WHERE roundid = Rounds.roundid)'
    + '   OR EXISTS(SELECT 1 FROM RaceChart WHERE roundid = Rounds.roundid'
    + '            AND finishtime IS NULL AND finishplace IS NULL))'
    + ' ORDER BY seq');
}

/**
 * Whether autopilot should start the playlist entry now. Groups with no
 * racers are skipped (true with skip). Not everyone checked in: wait.
 */
export async function readyToStart(db: TypedDb, settings: Settings, entry: PlaylistRow, anyway: boolean): Promise<'go' | 'skip' | 'wait'> {
  const wave = await waveFor(db, entry.classid);
  if (wave.total === 0 || (wave.checkedIn === 0 && Number(entry.round) === 1 && anyway)) return 'skip';
  if (wave.checkedIn < wave.total && !anyway) {
    await settings.set('derbynext-waiting', entry.classid);
    return 'wait';
  }
  await settings.set('derbynext-waiting', 0);
  return 'go';
}

export type AutopilotResult =
  | { status: 'racing' }
  | { status: 'waiting'; wave: Wave }
  | { status: 'done' }
  | { status: 'stuck'; message: string };

/** Start Racing: carry on with the current heat, or start the next group in the racing order. */
export async function startAutopilot(ctx: RacingContext, anyway = false): Promise<AutopilotResult> {
  const { db, settings } = ctx;
  await settings.set('derbynext-autopilot', 1);
  await clearHeatCheck(settings);  // starting again keeps a held heat's results
  const now = await getRunningRound(db, settings);
  if (!anyway && await racingStateAllowed(db, now) && settings.integer('derbynext-waiting', 0) === 0) {
    return await setRacingState(ctx, 1) ? { status: 'racing' } : { status: 'stuck', message: 'Racing couldn’t start on this heat.' };
  }
  await playlistFromPlan(db, settings);
  const waitingFor = settings.integer('derbynext-waiting', 0);
  for (const entry of await unfinishedEntries(db)) {
    // "Start anyway" applies to the group the race was waiting on, not those after it
    const decision = await readyToStart(db, settings, entry, anyway && (waitingFor === 0 || waitingFor === entry.classid));
    if (decision === 'wait') return { status: 'waiting', wave: await waveFor(db, entry.classid) };
    if (decision === 'skip') continue;
    if (!await startPlaylistEntry(ctx, entry)) {
      return { status: 'stuck', message: `${(await waveFor(db, entry.classid)).group} couldn’t be scheduled: at least two racers need to be checked in.` };
    }
    return await setRacingState(ctx, 1) ? { status: 'racing' } : { status: 'stuck', message: 'Racing couldn’t start.' };
  }
  await settings.set('derbynext-waiting', 0);
  return { status: 'done' };
}

// ---- The bad-result guard ----
// On autopilot, a heat with a time far from the race's usual times (a
// sensor glitch, a car off the track) doesn't count silently: racing
// stops and the Race Console asks whether to keep it or rerun the heat.

export interface HeatCheck {
  roundid: number;
  heat: number;
  group: string;
  lanes: { lane: number; carnumber: string; time: number }[];
  /** Most cars take between these (seconds) */
  usual: { low: number; high: number };
}

const CHECK_KEY = 'derbynext-check-heat';

/** The race's usual time, from heats already run: needs eight times to say. */
async function usualTimes(db: TypedDb, roundid: number, heat: number): Promise<number[]> {
  return (await db.all<{ t: number }>(
    // 9.999 and up is how timers say a car didn't finish: not a usual time
    'SELECT finishtime AS t FROM RaceChart WHERE finishtime > 0 AND finishtime < 9.99 AND NOT (roundid = :roundid AND heat = :heat) ORDER BY finishtime',
    { roundid, heat })).map((r) => Number(r.t));
}

/** A heat's times that are far from the usual (over 1.6 times or under 0.6 times the median). */
export async function suspectHeat(db: TypedDb, roundid: number, heat: number): Promise<HeatCheck | null> {
  const times = await usualTimes(db, roundid, heat);
  if (times.length < 8) return null;
  const median = times[Math.floor(times.length / 2)]!;
  const odd = (await db.all<{ lane: number; carnumber: string; t: number }>(
    'SELECT lane, carnumber, finishtime AS t FROM RaceChart JOIN RegistrationInfo USING (racerid)'
    + ' WHERE roundid = :roundid AND heat = :heat AND finishtime IS NOT NULL ORDER BY lane', { roundid, heat }))
    .filter((r) => Number(r.t) > median * 1.6 || Number(r.t) < median * 0.6);
  if (odd.length === 0) return null;
  const group = await db.value<string>('SELECT class FROM Classes JOIN Rounds USING (classid) WHERE roundid = :roundid', { roundid }) ?? '';
  return {
    roundid, heat, group,
    lanes: odd.map((r) => ({ lane: Number(r.lane), carnumber: String(r.carnumber), time: Number(r.t) })),
    usual: { low: times[Math.floor(times.length * 0.1)]!, high: times[Math.floor(times.length * 0.9)]! },
  };
}

export function heatToCheck(settings: Settings): HeatCheck | null {
  try {
    const v = settings.string(CHECK_KEY, '');
    return v ? JSON.parse(v) as HeatCheck : null;
  } catch {
    return null;
  }
}

/** Holds a suspect heat for the coordinator: returns true if racing should stop here. */
export async function holdIfSuspect(db: TypedDb, settings: Settings, roundid: number, heat: number): Promise<boolean> {
  if (!autopilotOn(settings) || settings.boolean('use-points')) return false;
  const check = await suspectHeat(db, roundid, heat);
  if (!check) return false;
  await settings.set(CHECK_KEY, JSON.stringify(check));
  return true;
}

export async function clearHeatCheck(settings: Settings): Promise<void> {
  await settings.set(CHECK_KEY, '');
}

/** Rerun the held heat: its results are kept for Undo (heat.reinstate), and racing goes on with it. */
export async function rerunHeldHeat(ctx: RacingContext): Promise<boolean> {
  const { db, settings } = ctx;
  const check = heatToCheck(settings);
  await clearHeatCheck(settings);
  if (!check) return false;
  await setCurrentHeat(db, settings, check.roundid, check.heat);
  await captureLastHeatResults(db, settings, check.roundid, check.heat);
  await db.run('UPDATE RaceChart SET finishtime = NULL, finishplace = NULL, completed = NULL WHERE roundid = :roundid AND heat = :heat',
    { roundid: check.roundid, heat: check.heat });
  return setRacingState(ctx, 1);
}
