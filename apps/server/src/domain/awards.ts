// Award lists for the awards editor, judging, presentation, and export.

import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { aggregateClasses, jsonAllClasses, type AggregateClass } from './groups.ts';
import { ordinal } from './racing.ts';
import { classesAndRanks, StandingsOracle } from './standings.ts';

export const AD_HOC_AWARDTYPEID = 6;
const BALLOTID = 1;

/**
 * usort() as PHP 8 runs it for short arrays (zend_insert_sort), with the
 * stable-sort fallback that breaks comparator ties by original position.
 */
export function phpUsort<T>(items: T[], cmp: (a: T, b: T) => number): T[] {
  const a = items.map((v, i) => ({ v, i }));
  const c = (x: { v: T; i: number }, y: { v: T; i: number }) => {
    const r = cmp(x.v, y.v);
    return r !== 0 ? r : x.i < y.i ? -1 : 1;
  };
  const gt = (i: number, j: number) => c(a[i], a[j]) > 0;
  const swp = (i: number, j: number) => {
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  };
  const sort3 = (x: number, y: number, z: number) => {
    if (!gt(x, y)) {
      if (!gt(y, z)) return;
      swp(y, z);
      if (gt(x, y)) swp(x, y);
      return;
    }
    if (!gt(z, y)) { swp(x, z); return; }
    swp(x, y);
    if (gt(y, z)) swp(y, z);
  };
  const sort4 = () => {
    sort3(0, 1, 2);
    if (gt(2, 3)) { swp(2, 3); if (gt(1, 2)) { swp(1, 2); if (gt(0, 1)) swp(0, 1); } }
  };
  const n = a.length;
  if (n === 2) { if (gt(0, 1)) swp(0, 1); }
  else if (n === 3) sort3(0, 1, 2);
  else if (n === 4) sort4();
  else if (n === 5) {
    sort4();
    if (gt(3, 4)) { swp(3, 4); if (gt(2, 3)) { swp(2, 3); if (gt(1, 2)) { swp(1, 2); if (gt(0, 1)) swp(0, 1); } } }
  } else if (n > 5) {
    for (let i = 1; i < n; i++) {
      let j = i;
      while (j > 0 && gt(j - 1, j)) { swp(j - 1, j); j--; }
    }
  }
  return a.map((x) => x.v);
}

export function topologicalSort(agg: AggregateClass[]): AggregateClass[] {
  return phpUsort(agg, (x, y) => {
    const xInY = y.constituents.some((c) => Number(c) === x.classid);
    if (xInY) return 1;
    const yInX = x.constituents.some((c) => Number(c) === y.classid);
    return yInX ? -1 : 0;
  });
}

export function aggregateConstituentsTc(agg: AggregateClass[]): Map<string, string[]> {
  const byId = new Map(agg.map((cl) => [String(cl.classid), cl]));
  const tc = new Map(agg.map((cl) => [String(cl.classid), cl.constituents.map(String)]));
  let repeat: boolean;
  do {
    repeat = false;
    for (const cl of agg) {
      const mine = tc.get(String(cl.classid))!;
      for (const constituent of [...mine]) {
        const sub = byId.get(constituent);
        if (!sub) continue;
        for (const second of sub.constituents) {
          const s = String(second);
          if (!mine.includes(s)) { mine.push(s); repeat = true; }
        }
      }
    }
  } while (repeat);
  return tc;
}

export interface Award {
  classid: number | null;
  rankid: number | null;
  awardid: number;
  awardname: string;
  awardtype: string;
  awardtypeid: number;
  racerid: number | null;
  firstname: string | null;
  lastname: string | null;
  carnumber: number | null;
  carname: string | null;
  sort: number;
}

interface AwardRecipientRow extends Record<string, unknown> {
  racerid: number;
  firstname: string;
  lastname: string;
  carnumber: number;
  carname: string | null;
}

interface AwardRow extends Record<string, unknown> {
  awardid: number;
  awardname: string;
  awardtype: string;
  awardtypeid: number;
  classid: number | null;
  rankid: number | null;
  racerid: number | null;
  sort: number | null;
}

export async function allAwards(db: TypedDb, includeAdHoc: boolean, sortBias = 0): Promise<Award[]> {
  const recipients = new Map<number, AwardRecipientRow>();
  for (const r of await db.all<AwardRecipientRow>(
    'SELECT Awards.racerid, firstname, lastname, carnumber, carname'
    + ' FROM Awards INNER JOIN RegistrationInfo ON Awards.racerid = RegistrationInfo.racerid',
  )) {
    recipients.set(r.racerid, r);
  }
  return (await db.all<AwardRow>(
    'SELECT awardid, awardname, awardtype, Awards.awardtypeid, Awards.classid, Awards.rankid, racerid, sort'
    + ' FROM Awards INNER JOIN AwardTypes ON Awards.awardtypeid = AwardTypes.awardtypeid'
    + (includeAdHoc ? '' : ` WHERE Awards.awardtypeid <> ${AD_HOC_AWARDTYPEID}`)
    + ' ORDER BY sort, awardtype, awardname',
  )).map((row) => {
    const racer = row.racerid === null ? undefined : recipients.get(row.racerid);
    return {
      classid: row.classid,
      rankid: row.rankid,
      awardid: row.awardid,
      awardname: row.awardname,
      awardtype: row.awardtype,
      awardtypeid: row.awardtypeid,
      racerid: row.racerid,
      firstname: racer?.firstname ?? null,
      lastname: racer?.lastname ?? null,
      carnumber: racer?.carnumber ?? null,
      carname: racer?.carname ?? null,
      sort: sortBias + (row.sort ?? 0),
    };
  });
}

async function jsonAwardTypes(db: TypedDb, includeAdHoc: boolean) {
  return (await db.all<{ awardtypeid: number; awardtype: string }>(
    'SELECT awardtypeid, awardtype FROM AwardTypes'
    + (includeAdHoc ? '' : ` WHERE awardtypeid <> ${AD_HOC_AWARDTYPEID}`) + ' ORDER BY awardtypeid',
  )).map((t) => ({ awardtypeid: t.awardtypeid, awardtype: t.awardtype }));
}

export async function awardEligibility(db: TypedDb): Promise<(award: Pick<Award, 'classid' | 'rankid'>) => {
  classids: (number | string | null)[];
  rankids: (number | string | null)[];
}> {
  const { classseq, rankseq } = await classesAndRanks(db);
  const agg = await aggregateClasses(db);
  const aggById = new Map(agg.map((cl) => [cl.classid, cl]));
  const tc = aggregateConstituentsTc(agg);
  return (award) => {
    const aggClass = award.classid === null ? undefined : aggById.get(award.classid);
    let classids: (number | string | null)[];
    if (award.classid === 0 || award.classid === null) classids = classseq;
    else if (aggClass) classids = tc.get(String(award.classid))!;
    else classids = [award.classid];

    let rankids: (number | string | null)[];
    if (award.rankid !== 0 && award.rankid !== null) rankids = [award.rankid];
    else if (award.classid !== 0 && award.classid !== null && aggClass) {
      rankids = aggClass.rankids.length > 0 ? aggClass.rankids : rankseq;
    } else rankids = rankseq;
    return { classids, rankids };
  };
}

async function jsonAllAwards(db: TypedDb, includeAdHoc: boolean) {
  const awards = await allAwards(db, includeAdHoc);
  const eligibility = await awardEligibility(db);
  return Promise.all(awards.map(async (award) => {
    const { classids: eligibleClassids, rankids: eligibleRankids } = eligibility(award);
    const depth = await db.one<{ depth: number }>(
      'SELECT depth FROM BallotAwards WHERE awardid = :awardid AND ballotid = :ballotid',
      { awardid: award.awardid, ballotid: BALLOTID },
    );
    const votes = (await db.all<{ racerid: number; score: number; firstname: string; lastname: string; carnumber: number }>(
      'SELECT Votes.racerid, COUNT(*) AS score, firstname, lastname, carnumber'
      + ' FROM Votes INNER JOIN RegistrationInfo ON Votes.racerid = RegistrationInfo.racerid'
      + ' WHERE Votes.awardid = :awardid GROUP BY Votes.racerid, firstname, lastname, carnumber ORDER BY COUNT(*) DESC',
      { awardid: award.awardid },
    )).map((v) => ({
      racerid: v.racerid,
      score: v.score,
      carnumber: v.carnumber,
      firstname: v.firstname,
      lastname: v.lastname,
    }));

    return {
      awardid: award.awardid,
      awardname: award.awardname,
      awardtype: award.awardtype,
      awardtypeid: award.awardtypeid,
      adhoc: award.awardtypeid === AD_HOC_AWARDTYPEID,
      classid: award.classid,
      'eligible-classids': eligibleClassids.map(Number),
      'eligible-rankids': eligibleRankids,
      rankid: award.rankid,
      racerid: award.racerid,
      firstname: award.firstname ?? '',
      lastname: award.lastname ?? '',
      carnumber: award.carnumber,
      sort: award.sort,
      ballot_depth: depth === undefined ? 0 : depth.depth,
      votes,
    };
  }));
}

export interface SpeedAward {
  racerid: number | null;
  awardkey: string;
  place: number;
  classid: number | null;
  rankid: number | null;
  awardname: string;
  awardtype: string;
  awardtypeid: number;
  sort: number;
  firstname: string | null;
  lastname: string | null;
  carnumber: number | null;
  carname: string | null;
}

export function nthFastest(n: number, label: string): string {
  return (n === 1 ? '' : `${ordinal(n) ?? ''} `) + 'Fastest in ' + label;
}

async function addSpeedGroup(
  db: TypedDb,
  n: number,
  bias: number,
  classid: number | null,
  rankid: number | null,
  label: string,
  noTrophiesFor: (number | null)[],
  finishers: number[][],
  awards: SpeedAward[],
): Promise<void> {
  let place = 0;
  for (let p = 0; place < n; ++p) {
    if (p >= finishers.length) { ++place; continue; }
    const excluded = new Set(noTrophiesFor.filter((x): x is number => x !== null));
    const recipients = new Map<number, number>();
    finishers[p].forEach((r, i) => {
      if (!excluded.has(r)) recipients.set(i, r);
    });
    if (recipients.size === 0) continue;
    const awardname = nthFastest(1 + place, label) + (recipients.size > 1 ? ' (Tie)' : '');
    for (let i = 0; i < recipients.size; ++i) {
      const racerid = recipients.has(i) ? recipients.get(i)! : null;
      const details = racerid === null
        ? undefined
        : await db.one<{ racerid: number; carnumber: number; lastname: string; firstname: string; carname: string | null }>(
          'SELECT racerid, carnumber, lastname, firstname, carname FROM RegistrationInfo WHERE racerid = :racerid',
          { racerid },
        );
      awards.push({
        classid,
        rankid,
        place: 1 + place,
        racerid,
        awardname,
        awardtype: 'Speed Trophy',
        awardtypeid: 5,
        sort: bias + place,
        firstname: details?.firstname ?? null,
        lastname: details?.lastname ?? null,
        carnumber: details?.carnumber ?? null,
        carname: details?.carname ?? null,
        awardkey: `speed-${1 + place}`
          + (finishers[p].length > 1 ? String.fromCharCode(97 + i) : '')
          + (classid !== null ? `-${classid}` : '')
          + (rankid !== null ? `-${rankid}` : ''),
      });
      noTrophiesFor.push(racerid);
    }
    ++place;
  }
}

export async function addSpeedAwards(db: TypedDb, awards: SpeedAward[]): Promise<number> {
  const settings = await Settings.load(db);
  const oneTrophyPer = settings.boolean('one-trophy-per');
  const packAggregateId = settings.integer('full-field-calc', 0);
  const standings = await StandingsOracle.load(db, settings);
  let noTrophiesFor: (number | null)[] = [];
  const nPack = settings.integer('n-pack-trophies', 3);
  const nDen = settings.integer('n-den-trophies', 3);
  const nRank = settings.integer('n-rank-trophies', 0);
  const { classes, ranks, rankseq } = await classesAndRanks(db);
  const supergroup = settings.labels().supergroup.singular;

  let maxDen = nDen;
  for (const cl of classes.values()) maxDen = Math.max(maxDen, cl.ntrophies ?? -1);
  let maxRank = nRank;
  for (const r of ranks.values()) maxRank = Math.max(maxRank, r.ntrophies ?? -1);
  const maxRanksPerDen = await db.value<number>('SELECT COUNT(*) FROM Ranks GROUP BY classid ORDER BY COUNT(*) desc') ?? 0;
  const reservedPerRank = maxRank;
  const reservedPerDen = maxDen + reservedPerRank * maxRanksPerDen;
  const reservedOverall = nPack + reservedPerDen * classes.size;

  const biasForPack = 0;
  if (standings.hasFullFieldStandings()) {
    await addSpeedGroup(db, nPack, biasForPack, null, null, supergroup, noTrophiesFor, standings.awardLadderFullField(), awards);
  } else if (packAggregateId > 0) {
    await addSpeedGroup(db, nPack, biasForPack, packAggregateId, null, supergroup, noTrophiesFor,
      standings.awardLadderClass(packAggregateId), awards);
  }

  let ordinalClass = 0;
  for (const agg of topologicalSort(await aggregateClasses(db))) {
    ++ordinalClass;
    const biasForDen = biasForPack + ordinalClass * reservedPerDen;
    if (agg.classid !== packAggregateId) {
      let ntrophies = agg.ntrophies ?? -1;
      if (ntrophies < 0) ntrophies = nDen;
      if (!oneTrophyPer) noTrophiesFor = [];
      await addSpeedGroup(db, ntrophies, biasForDen, agg.classid, null, agg.class, noTrophiesFor,
        standings.awardLadderClass(agg.classid), awards);
    }
  }

  let classid = -1;
  let biasForDen = 0;
  let rankWithinDen = 0;
  for (const r of rankseq) {
    const rank = ranks.get(String(r))!;
    if (rank.classid !== classid) {
      classid = rank.classid;
      ++ordinalClass;
      biasForDen = biasForPack + ordinalClass * reservedPerDen;
      rankWithinDen = 0;
      if (!oneTrophyPer) noTrophiesFor = [];
      let nThisDen = nDen;
      const cl = classes.get(String(classid));
      if (cl && cl.ntrophies !== null && cl.ntrophies >= 0) nThisDen = cl.ntrophies;
      await addSpeedGroup(db, nThisDen, biasForDen, classid, null, rank.class, noTrophiesFor,
        standings.awardLadderClass(classid), awards);
    }
    ++rankWithinDen;
    const biasForRank = biasForDen + nDen + rankWithinDen * reservedPerRank;
    if (!oneTrophyPer) noTrophiesFor = [];
    let nThisRank = nRank;
    if (rank.ntrophies !== null && rank.ntrophies >= 0) nThisRank = rank.ntrophies;
    await addSpeedGroup(db, nThisRank, biasForRank, classid, r, rank.rank, noTrophiesFor,
      standings.awardLadderSubgroup(r), awards);
  }
  return reservedOverall;
}

export type PresentationAward = (SpeedAward | Award) & { awardkey: string };

function cmpNullableStr(a: string | null, b: string | null): number {
  const sa = a ?? '';
  const sb = b ?? '';
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export async function awardsForPresentation(db: TypedDb) {
  const speed: SpeedAward[] = [];
  const bias = await addSpeedAwards(db, speed);
  const awards: PresentationAward[] = [
    ...speed,
    ...(await allAwards(db, true, bias)).map((a) => ({ ...a, awardkey: `award-${a.awardid}` })),
  ];
  const perClass = new Map<string, number>();
  const perRank = new Map<string, number>();
  let supergroupAwards = 0;
  for (const aw of awards) {
    if (aw.rankid !== null && aw.rankid !== undefined) {
      perRank.set(String(aw.rankid), (perRank.get(String(aw.rankid)) ?? 0) + 1);
    }
    if (aw.classid !== null && aw.classid !== undefined) {
      perClass.set(String(aw.classid), (perClass.get(String(aw.classid)) ?? 0) + 1);
    } else {
      ++supergroupAwards;
    }
  }
  const ordered = [...awards].sort((a, b) =>
    (a.sort !== b.sort ? (a.sort < b.sort ? -1 : 1) : 0)
    || cmpNullableStr(a.lastname, b.lastname)
    || cmpNullableStr(a.firstname, b.firstname));
  return { awards: ordered, supergroupAwards, perClass, perRank };
}

async function jsonSpeedAwards(db: TypedDb) {
  const awards: SpeedAward[] = [];
  await addSpeedAwards(db, awards);
  return awards.map((award) => {
    const a: Record<string, unknown> = {
      type: 'speed-award',
      racerid: award.racerid,
      key: award.awardkey,
      place: award.place,
    };
    if (award.rankid !== null) {
      a.category = 'subgroup';
      a.classid = award.classid;
      a.rankid = award.rankid;
    } else if (award.classid !== null) {
      a.category = 'group';
      a.classid = award.classid;
    } else {
      a.category = 'supergroup';
    }
    return a;
  });
}

export async function jsonOutAwards(db: TypedDb, set: (k: string, v: unknown) => void, includeAdHoc: boolean): Promise<void> {
  set('award-types', await jsonAwardTypes(db, includeAdHoc));
  set('awards', await jsonAllAwards(db, includeAdHoc));
  set('speed-awards', await jsonSpeedAwards(db));
  set('classes', await jsonAllClasses(db));
}
