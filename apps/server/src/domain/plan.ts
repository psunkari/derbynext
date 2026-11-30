// The race plan: what a first-time organizer answers instead of visiting
// the settings pages. Which club (it picks the event's words and groups),
// how many lanes, which timer, the groups, how many times each car runs
// each lane, times or points, and how many trophies. Saving a plan writes
// the settings and makes the groups; the settings pages stay for experts.
//
// The time estimate is from the plan and the roster, and once heats have
// run, from the race's own pace.

import { PUBLIC_PHONES, publicPhones } from './phones.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { cleanUpEmptyClassesAndRanks } from './groups.ts';
import { findOrCreatePartition, trimWhitespace } from './racers.ts';
import { FIRST_NAME_LAST_INITIAL, FULL_NAME } from './racing.ts';
import { countOneBits } from './schedule.ts';

export interface Club {
  key: string;
  /** Who it's for, as the plan offers it */
  name: string;
  /** What the club calls the event */
  event: string;
  /** What the club calls itself (supergroup), e.g. Pack */
  unit: string;
  /** What a group of racers is called (partition), e.g. Den */
  group: string;
  groups: string[];
}

export const CLUBS: readonly Club[] = [
  { key: 'cub-scouts', name: 'Cub Scouts', event: 'Pinewood Derby', unit: 'Pack', group: 'Den',
    groups: ['Lions', 'Tigers', 'Wolves', 'Bears', 'Webelos', 'Arrow of Light'] },
  { key: 'awana', name: 'Awana', event: 'Grand Prix', unit: 'Club', group: 'Club',
    groups: ['Cubbies', 'Sparks', 'T&T'] },
  { key: 'royal-rangers', name: 'Royal Rangers', event: 'Ranger Derby', unit: 'Outpost', group: 'Group',
    groups: ['Ranger Kids', 'Discovery Rangers', 'Adventure Rangers', 'Expedition Rangers'] },
  { key: 'scouts-canada', name: 'Scouts Canada', event: 'Kub Kar Rally', unit: 'Group', group: 'Section',
    groups: ['Beavers', 'Cubs', 'Scouts'] },
  { key: 'other', name: 'Another club', event: 'Derby', unit: 'Club', group: 'Group', groups: [] },
];

export type TimerKind = 'this-computer' | 'browser' | 'none';

export interface Plan {
  club: string;
  event: string;
  lanes: number;
  timer: TimerKind;
  /** The groups, in racing order */
  groups: string[];
  /** Times each car races in each lane */
  runsPerLane: number;
  scoring: 'times' | 'points';
  /** Trophies for each group's fastest, and for the fastest overall */
  groupTrophies: number;
  overallTrophies: number;
  /** Design awards from DESIGN_AWARDS the race gives (judges pick winners); undefined leaves awards as they are */
  designAwards?: string[];
  /**
   * Whose phones reach DerbyNext at the race (domain/phones.ts): everyone's
   * (families sign up, follow and vote), or only our own devices. Undefined
   * leaves it as it is.
   */
  phones?: 'everyone' | 'ours';
  /** How racer names appear on screens and standings ('initial' = Maya C., 'full' = Maya Chen). */
  nameStyle?: 'initial' | 'full';
}

/** Design awards most derbies give, offered on the plan. */
export const DESIGN_AWARDS = ['Best in Show', 'Most Creative', 'Best Paint Job', 'Funniest Car', 'Most Realistic', 'Best Use of Theme'];
const DESIGN_TYPE = 1; // "Design General"

export interface PlanState extends Plan {
  /** Whether a plan has been saved */
  done: boolean;
  /** Racers in each group, so the plan can tell which may go */
  racers: Record<string, number>;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

export function clubByKey(key: string): Club {
  return CLUBS.find((c) => c.key === key) ?? CLUBS.at(-1)!;
}

export async function readPlan(db: TypedDb, settings: Settings): Promise<PlanState> {
  const club = settings.string('derbynext-club', '');
  const preset = clubByKey(club || 'cub-scouts');
  const groups = await db.all<{ name: string; racers: number }>(
    'SELECT name, (SELECT COUNT(*) FROM RegistrationInfo r WHERE r.partitionid = p.partitionid) AS racers'
    + ' FROM Partitions p ORDER BY sortorder, partitionid');
  const timer = settings.string('derbynext-timer', '');
  const done = settings.boolean('derbynext-plan-done');
  const rawNameStyle = settings.get('name-style');
  const nameStyle: 'initial' | 'full' = rawNameStyle !== undefined
    ? (settings.integer('name-style', FULL_NAME) === FIRST_NAME_LAST_INITIAL ? 'initial' : 'full')
    : (done ? 'full' : 'initial');
  return {
    done,
    club: club || preset.key,
    event: settings.string('derbynext-event', preset.event),
    lanes: settings.integer('lane_count', 0) || 4,
    timer: timer === 'browser' || timer === 'none' ? timer : 'this-computer',
    groups: groups.length > 0 ? groups.map((g) => g.name) : [...preset.groups],
    runsPerLane: clamp(settings.integer('derbynext-runs-per-lane', 1), 1, 6),
    scoring: settings.boolean('use-points') ? 'points' : 'times',
    groupTrophies: settings.integer('n-den-trophies', 3),
    overallTrophies: settings.integer('n-pack-trophies', 3),
    designAwards: (await db.all<{ awardname: string }>('SELECT awardname FROM Awards WHERE awardtypeid = :t ORDER BY sort, awardid',
      { t: DESIGN_TYPE })).map((a) => a.awardname).filter((n) => DESIGN_AWARDS.includes(n)),
    racers: Object.fromEntries(groups.map((g) => [g.name, Number(g.racers)])),
    phones: publicPhones(settings) ? 'everyone' : 'ours',
    nameStyle,
  };
}

export interface PlanChanges {
  added: string[];
  removed: string[];
  /** Groups dropped from the plan that keep racers, so stay */
  kept: string[];
}

/** Saves a plan: the settings, and the groups (adding new ones, removing empty ones the plan drops). */
export async function applyPlan(db: TypedDb, settings: Settings, plan: Plan): Promise<PlanChanges> {
  const club = clubByKey(plan.club);
  const groups = [...new Set(plan.groups.map(trimWhitespace).filter((g) => g !== '' && g !== '0'))];
  await settings.set('derbynext-club', club.key);
  await settings.set('derbynext-event', trimWhitespace(plan.event) || club.event);
  await settings.set('supergroup-label', club.unit);
  await settings.set('partition-label', club.group);
  await settings.set('lane_count', clamp(plan.lanes, 1, 12));
  await settings.set('derbynext-timer', plan.timer);
  await settings.set('local-timer', plan.timer === 'this-computer' ? '1' : '0');
  await settings.set('derbynext-runs-per-lane', clamp(plan.runsPerLane, 1, 6));
  // Without a timer there are only finishing places, so points scoring.
  await settings.set('use-points', plan.scoring === 'points' || plan.timer === 'none' ? '1' : '0');
  await settings.set('n-den-trophies', clamp(plan.groupTrophies, 0, 10));
  await settings.set('n-pack-trophies', clamp(plan.overallTrophies, 0, 10));
  if (plan.designAwards) await setDesignAwards(db, plan.designAwards);
  if (plan.phones) await settings.set(PUBLIC_PHONES, plan.phones === 'everyone' ? '1' : '0');
  if (plan.nameStyle) {
    await settings.set('name-style', plan.nameStyle === 'initial' ? String(FIRST_NAME_LAST_INITIAL) : String(FULL_NAME));
  }

  const existing = await db.all<{ partitionid: number; name: string; racers: number }>(
    'SELECT partitionid, name, (SELECT COUNT(*) FROM RegistrationInfo r WHERE r.partitionid = p.partitionid) AS racers'
    + ' FROM Partitions p');
  const changes: PlanChanges = { added: [], removed: [], kept: [] };
  for (const name of groups) {
    if (!existing.some((e) => e.name === name)) changes.added.push(name);
    await findOrCreatePartition(db, name);
  }
  for (const e of existing) {
    if (groups.includes(e.name)) continue;
    if (Number(e.racers) > 0) {
      changes.kept.push(e.name);
      continue;
    }
    await db.run('DELETE FROM Partitions WHERE partitionid = :partitionid', { partitionid: e.partitionid });
    changes.removed.push(e.name);
  }
  if (changes.removed.length > 0) {
    await cleanUpEmptyClassesAndRanks(db, settings);
    // A group's own racing class goes with it when nothing else uses it
    await db.run('DELETE FROM Rounds WHERE classid NOT IN (SELECT classid FROM Classes)');
  }
  // The plan's order is the racing order
  const order = [...groups, ...changes.kept];
  for (const [i, name] of order.entries()) {
    await db.run('UPDATE Partitions SET sortorder = :n WHERE name = :name', { n: i + 1, name });
    await db.run('UPDATE Classes SET sortorder = :n WHERE class = :name', { n: i + 1, name });
  }
  await settings.set('derbynext-plan-done', '1');
  return changes;
}

export interface GroupEstimate {
  name: string;
  racers: number;
  checkedIn: number;
  heats: number;
  /** Whether heats is the scheduled count rather than a forecast */
  scheduled: boolean;
  heatsRun: number;
}

export interface Estimate {
  groups: GroupEstimate[];
  heats: number;
  heatsRun: number;
  /** Seconds a heat takes, door to door */
  heatSeconds: number;
  /** Whether heatSeconds comes from this race's own heats */
  measured: boolean;
  minutes: number;
  minutesLeft: number;
}

export const DEFAULT_HEAT_SECONDS = 50;

/** How long the first round of each group will take: heats from the plan, or the schedule once there is one. */
export async function estimate(db: TypedDb, settings: Settings): Promise<Estimate> {
  const lanes = Math.max(1, settings.integer('lane_count', 0) - countOneBits(settings.integer('unused-lane-mask', 0))) || 4;
  const runs = clamp(settings.integer('derbynext-runs-per-lane', 1), 1, 6);
  const rows = await db.all<{ classid: number; name: string; racers: number; checkedin: number; roundid: number | null }>(
    'SELECT c.classid, c.class AS name,'
    + ' (SELECT COUNT(*) FROM RegistrationInfo r WHERE r.classid = c.classid) AS racers,'
    + ' (SELECT COUNT(*) FROM RegistrationInfo r WHERE r.classid = c.classid AND r.passedinspection = 1) AS checkedin,'
    + ' (SELECT MIN(roundid) FROM Rounds WHERE Rounds.classid = c.classid) AS roundid'
    + ' FROM Classes c WHERE c.classid NOT IN (SELECT dependent FROM ConstituentClasses)'
    + ' ORDER BY c.sortorder, c.classid');
  const groups = await Promise.all(rows.map(async (r): Promise<GroupEstimate> => {
    const scheduledHeats = r.roundid ? await db.value<number>('SELECT COUNT(DISTINCT heat) FROM RaceChart WHERE roundid = :roundid', { roundid: r.roundid }) ?? 0 : 0;
    const heatsRun = r.roundid ? await db.value<number>(
      "SELECT COUNT(DISTINCT heat) FROM RaceChart WHERE roundid = :roundid AND COALESCE(completed, '') <> ''", { roundid: r.roundid }) ?? 0 : 0;
    const racers = Number(r.racers);
    return {
      name: r.name,
      racers,
      checkedIn: Number(r.checkedin),
      heats: scheduledHeats > 0 ? Number(scheduledHeats) : racers > 0 ? runs * Math.max(racers, lanes) : 0,
      scheduled: scheduledHeats > 0,
      heatsRun: Number(heatsRun),
    };
  }));
  const pace = await measuredPace(db);
  const heatSeconds = pace ?? DEFAULT_HEAT_SECONDS;
  const heats = groups.reduce((n, g) => n + g.heats, 0);
  const heatsRun = groups.reduce((n, g) => n + g.heatsRun, 0);
  return {
    groups,
    heats,
    heatsRun,
    heatSeconds,
    measured: pace !== null,
    minutes: Math.ceil((heats * heatSeconds) / 60),
    minutesLeft: Math.ceil((Math.max(0, heats - heatsRun) * heatSeconds) / 60),
  };
}

/** The usual time between one heat finishing and the next, once five or more have run back to back. */
async function measuredPace(db: TypedDb): Promise<number | null> {
  const times = (await db.all<{ completed: string }>(
    "SELECT MAX(completed) AS completed FROM RaceChart WHERE COALESCE(completed, '') <> ''"
    + ' GROUP BY roundid, heat ORDER BY 1'))
    .map((r) => Date.parse(String(r.completed).replace(' ', 'T')))
    .filter((t) => Number.isFinite(t));
  const gaps: number[] = [];
  for (let i = 1; i < times.length; ++i) {
    const gap = (times.at(i)! - times.at(i - 1)!) / 1000;
    // Breaks between groups aren't the pace
    if (gap >= 10 && gap <= 300) gaps.push(gap);
  }
  if (gaps.length < 5) return null;
  gaps.sort((a, b) => a - b);
  return Math.round(gaps.at(Math.floor(gaps.length / 2))!);
}

/**
 * Makes the plan's design awards and removes offered ones the plan no longer
 * has, unless a winner was already picked. Awards made on Set Up Awards are left alone.
 */
async function setDesignAwards(db: TypedDb, wanted: string[]): Promise<void> {
  const want = new Set(wanted.filter((n) => DESIGN_AWARDS.includes(n)));
  const have = await db.all<{ awardid: number; awardname: string; racerid: number | null }>(
    'SELECT awardid, awardname, racerid FROM Awards WHERE awardtypeid = :t', { t: DESIGN_TYPE });
  for (const a of have) {
    if (DESIGN_AWARDS.includes(a.awardname) && !want.has(a.awardname) && !Number(a.racerid)) {
      await db.run('DELETE FROM Awards WHERE awardid = :id', { id: a.awardid });
    }
  }
  const names = new Set(have.map((a) => a.awardname));
  for (const name of DESIGN_AWARDS) {
    if (!want.has(name) || names.has(name)) continue;
    await db.run('INSERT INTO Awards (awardname, awardtypeid, classid, rankid, racerid, sort)'
      + ' VALUES (:name, :t, 0, 0, 0, 1 + (SELECT COALESCE(MAX(sort), 0) FROM Awards))', { name, t: DESIGN_TYPE });
  }
}
