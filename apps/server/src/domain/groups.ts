// Typed domain logic and repository for classes (groups), ranks (subgroups),
// partitions (dens), and aggregate classes.

import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import {
  fillInMissingRosterEntries,
  findOrCreateClass,
  findOrCreateRank,
  recordAction,
} from './racers.ts';

export async function useGroups(db: TypedDb): Promise<boolean> {
  return (await db.value<number>('SELECT COUNT(*) FROM Classes') ?? 0) > 1;
}

export function useSubgroups(settings: Settings): boolean {
  return settings.boolean('use-subgroups');
}

export function groupFormationRule(settings: Settings): string {
  return settings.string('group-formation-rule', 'by-partition');
}

export async function createClass(db: TypedDb, classname: string, withFirstRound = true): Promise<number> {
  let sortorder = await db.value<number>('SELECT 1 + MAX(sortorder) FROM Classes');
  if (!sortorder) {
    sortorder = await db.value<number>('SELECT 1 + COUNT(*) FROM Classes') ?? 1;
  }
  await db.run('INSERT INTO Classes(class) VALUES(:classname)', { classname });
  const classid = (await db.value<number>('SELECT classid FROM Classes WHERE class = :classname', { classname }))!;
  await db.run('UPDATE Classes SET sortorder = :sortorder WHERE classid = :classid', { classid, sortorder });
  await recordAction(db, { action: 'class.*create', class: classname, classid });
  if (withFirstRound) {
    await db.run(
      'INSERT INTO Rounds(round, classid) SELECT 1, classid FROM Classes WHERE classid = :classid'
      + ' AND NOT EXISTS(SELECT 1 FROM Rounds WHERE Rounds.classid = Classes.classid AND Rounds.round = 1)',
      { classid },
    );
    const roundid = (await db.value<number>('SELECT roundid FROM Rounds WHERE round = 1 AND classid = :classid', { classid }))!;
    await recordAction(db, { action: 'round.*create', roundid, classid, round: 1 });
  }
  return classid;
}

export async function createAggregateClass(
  db: TypedDb,
  classname: string,
  constituents: (number | string)[],
  rankids: (number | string)[],
  durable: number | boolean,
): Promise<number> {
  const classid = await createClass(db, classname, false);
  const cons = constituents.map((c) => String(c)).filter((s) => s.length > 0).join(',');
  const ranks = rankids.map((r) => String(r)).filter((s) => s.length > 0).join(',');
  await db.run(
    'UPDATE Classes SET constituents = :constituents, rankids = :rankids, durable = :durable WHERE classid = :classid',
    { constituents: cons, rankids: ranks, durable: durable ? 1 : 0, classid },
  );
  for (const ante of cons.split(',')) {
    if (ante === '') continue;
    await db.run('INSERT INTO ConstituentClasses(antecedent, dependent) VALUES(:ante, :dep)', {
      ante: Number(ante),
      dep: classid,
    });
  }
  return classid;
}

/**
 * When an aggregate class's only round is deleted, delete the class too (so
 * its name can be reused), along with playlist entries for missing classes.
 */
export async function maybeCleanUpAggregateClassForRound(db: TypedDb, roundid: number): Promise<void> {
  const classid = await db.value<number>('SELECT classid FROM Rounds WHERE roundid = :roundid', { roundid }) ?? null;
  if ((await db.value<number>('SELECT COUNT(*) FROM Rounds WHERE classid = :classid', { classid }) ?? 0) > 1) return;
  const deleted = (await db.run(
    "DELETE FROM Classes WHERE classid = :classid AND constituents > '' AND durable = 0"
    + ' AND (SELECT COUNT(*) FROM Rounds WHERE classid = Classes.classid) <= 1',
    { classid },
  )).changes;
  await recordAction(db, { action: 'class.*delete', classid });
  if (deleted > 0) {
    await db.run('DELETE FROM ConstituentClasses WHERE dependent = :classid', { classid });
  }
  await db.run('DELETE FROM RaceInfo WHERE itemkey = :key AND itemvalue = :value', {
    key: 'full-field-calc',
    value: classid === null ? null : String(classid),
  });
  await db.run('DELETE FROM Playlist WHERE NOT EXISTS(SELECT 1 FROM Classes WHERE classid = Playlist.classid)');
}

/** Assumes the rank has no racers. */
export async function deleteRank(db: TypedDb, rankid: number): Promise<void> {
  await recordAction(db, { action: 'rank.*delete', rankid });
  await db.run('DELETE FROM Ranks WHERE rankid = :rankid', { rankid });
  await db.run('DELETE FROM Awards WHERE rankid = :rankid', { rankid });
  await db.run('DELETE FROM Partitions WHERE rankid = :rankid', { rankid });
}

/** Deletes the class with its ranks, rounds, schedules, awards and playlist entries. */
export async function deleteClass(db: TypedDb, classid: number): Promise<void> {
  for (const row of await db.all<{ rankid: number }>('SELECT rankid FROM Ranks WHERE classid = :classid', { classid })) {
    await deleteRank(db, row.rankid);
  }
  await db.run('DELETE FROM RaceChart WHERE roundid IN (SELECT roundid FROM Rounds WHERE classid = :classid)', { classid });
  await db.run('DELETE FROM Roster WHERE roundid IN (SELECT roundid FROM Rounds WHERE classid = :classid)', { classid });
  if ((await db.value<number>('SELECT COUNT(*) FROM Rounds WHERE classid = :classid', { classid }) ?? 0) > 0) {
    await db.run('DELETE FROM Rounds WHERE classid = :classid', { classid });
  }
  await db.run('DELETE FROM Awards WHERE classid = :classid', { classid });
  await db.run('DELETE FROM Playlist WHERE classid = :classid', { classid });
  await db.run('DELETE FROM ConstituentClasses WHERE dependent = :classid', { classid });
  await db.run('DELETE FROM Classes WHERE classid = :classid', { classid });
  await recordAction(db, { action: 'class.*delete', classid });
  await db.run('DELETE FROM RaceInfo WHERE itemkey = :key AND itemvalue = :value', {
    key: 'full-field-calc',
    value: String(classid),
  });
}

export async function updateNtrophies(db: TypedDb, classid: number, ntrophies: number): Promise<void> {
  await db.run('UPDATE Classes SET ntrophies = :ntrophies WHERE classid = :classid', { classid, ntrophies });
}

/** Renumber partitions in class, then rank, order. */
export async function reorderPartitions(db: TypedDb): Promise<void> {
  const ids = (await db.all<{ partitionid: number }>(
    'SELECT partitionid FROM Partitions INNER JOIN Ranks ON Partitions.rankid = Ranks.rankid'
    + ' INNER JOIN Classes ON Classes.classid = Ranks.classid ORDER BY Classes.sortorder, Ranks.sortorder, Classes.classid, Ranks.rankid, Partitions.partitionid',
  )).map((r) => r.partitionid);
  // Written last-to-first, so a partition listed twice keeps its first position.
  for (let i = ids.length; i > 0; --i) {
    await db.run('UPDATE Partitions SET sortorder = :sortorder WHERE partitionid = :partitionid', {
      sortorder: i,
      partitionid: ids[i - 1]!,
    });
  }
}

export async function recordActionPartitionStructure(db: TypedDb, oneGroup: boolean): Promise<void> {
  const ranks = await db.all<Record<string, unknown>>(
    'SELECT rankid, classid, roundid FROM Ranks INNER JOIN Classes USING (classid)'
    + ' INNER JOIN Rounds USING (classid) WHERE round = 1'
    + ' AND NOT EXISTS(SELECT 1 FROM Partitions WHERE rankid = Ranks.rankid) ORDER BY rankid',
  );
  const partitions = await db.all<Record<string, unknown>>(
    'SELECT partitionid, classid, rankid, roundid FROM Partitions INNER JOIN Ranks USING (rankid)'
    + ' INNER JOIN Classes USING (classid) INNER JOIN Rounds USING (classid) WHERE round = 1 ORDER BY partitionid',
  );
  await recordAction(
    db,
    oneGroup
      ? { action: 'partition.*structure', class: 'All Racers', partitions, ranks }
      : { action: 'partition.*structure', partitions, ranks },
  );
}

export async function formGroupsByRule(db: TypedDb, rule: string): Promise<void> {
  if (rule !== 'one-group' && rule !== 'by-partition') return;
  await db.exec('DELETE FROM Roster');
  await db.exec('DELETE FROM Rounds');
  await db.exec('DELETE FROM ConstituentClasses');
  await db.exec('DELETE FROM Awards WHERE rankid IS NOT NULL OR classid IS NOT NULL');
  await db.exec('DELETE FROM Classes');
  await db.exec('DELETE FROM Ranks');
  await db.run('DELETE FROM RaceInfo WHERE itemkey = :key', { key: 'full-field-calc' });
  if (rule === 'one-group') {
    const classid = await findOrCreateClass(db, 'All Racers');
    await db.run('INSERT INTO Ranks(rank, classid, sortorder) SELECT name, :classid, sortorder FROM Partitions ORDER BY partitionid', { classid });
    await db.run(
      'UPDATE RegistrationInfo SET classid = :classid, rankid = (SELECT rankid FROM Ranks WHERE rank ='
      + ' (SELECT name FROM Partitions WHERE Partitions.partitionid = RegistrationInfo.partitionid))',
      { classid },
    );
    await db.exec('UPDATE Partitions SET rankid = (SELECT rankid FROM Ranks WHERE Ranks.rank = Partitions.name)');
  } else {
    // Each ORDER BY is the order SQLite reads these in (Classes through its index on class)
    await db.exec('INSERT INTO Classes(class, sortorder) SELECT name, sortorder FROM Partitions ORDER BY partitionid');
    await db.exec(
      'UPDATE RegistrationInfo SET classid = (SELECT classid FROM Classes WHERE class ='
      + ' (SELECT name FROM Partitions WHERE Partitions.partitionid = RegistrationInfo.partitionid))',
    );
    await db.exec('INSERT INTO Ranks(rank, classid, sortorder) SELECT class, classid, 1 FROM Classes ORDER BY class');
    await db.exec('UPDATE RegistrationInfo SET rankid = (SELECT rankid FROM Ranks WHERE Ranks.classid = RegistrationInfo.classid)');
    await db.exec('UPDATE Partitions SET rankid = (SELECT rankid FROM Ranks WHERE Ranks.rank = Partitions.name)');
    await db.exec('INSERT INTO Rounds(round, classid) SELECT 1, classid FROM Classes ORDER BY class');
  }
  await fillInMissingRosterEntries(db);
}

export async function cleanUpEmptyClassesAndRanks(db: TypedDb, settings: Settings): Promise<void> {
  for (const rank of await db.all<{ rankid: number; classid: number }>(
    'SELECT rankid, classid FROM Ranks WHERE rankid NOT IN (SELECT DISTINCT rankid FROM Partitions)',
  )) {
    const antecedentCount = await db.value<number>(
      'SELECT COUNT(*) FROM ConstituentClasses WHERE antecedent = :classid',
      { classid: rank.classid },
    ) ?? 0;
    const minRankId = await db.value<number>(
      'SELECT MIN(rankid) FROM Ranks WHERE classid = :classid',
      { classid: rank.classid },
    );
    if (antecedentCount > 0 && minRankId === rank.rankid) {
      continue; // keep the first rank of a class that an aggregate depends on
    }
    await db.run('DELETE FROM Ranks WHERE rankid = :rankid', { rankid: rank.rankid });
  }
  if (groupFormationRule(settings) !== 'one-group') {
    await db.exec(
      'DELETE FROM Classes WHERE classid NOT IN (SELECT DISTINCT classid FROM Ranks)'
      + "   AND classid NOT IN (SELECT DISTINCT antecedent FROM ConstituentClasses) AND constituents = '' AND rankids = ''",
    );
  }
  await db.exec("DELETE FROM RaceInfo WHERE itemkey = 'full-field-calc' AND itemvalue NOT IN (SELECT CAST(classid AS TEXT) FROM Classes)");
  await db.exec('DELETE FROM Rounds WHERE classid NOT IN (SELECT classid FROM Classes)');
  await db.exec('DELETE FROM Roster WHERE roundid NOT IN (SELECT roundid FROM Rounds)');
  await db.exec('DELETE FROM RaceChart WHERE roundid NOT IN (SELECT roundid FROM Rounds)');
  await db.exec('DELETE FROM Playlist WHERE classid NOT IN (SELECT classid FROM Classes)');
  await db.exec('DELETE FROM Awards WHERE classid IS NOT NULL AND classid <> 0 AND classid NOT IN (SELECT classid FROM Classes)');
  await db.exec('DELETE FROM Awards WHERE rankid IS NOT NULL AND rankid <> 0 AND rankid NOT IN (SELECT rankid FROM Ranks)');
}

/** Returns seed, or seed-1, seed-2, ... */
export async function chooseUnusedClassName(db: TypedDb, seed: string): Promise<string> {
  const taken = async (name: string) => (await db.value<number>('SELECT COUNT(*) FROM Classes WHERE class = :classname', { classname: name }) ?? 0) !== 0;
  if (!await taken(seed)) return seed;
  for (let i = 1; ; ++i) {
    const name = `${seed}-${i}`;
    if (!await taken(name)) return name;
  }
}

export async function movePartition(
  db: TypedDb,
  settings: Settings,
  divId: number,
  groupField: string,
  groupId: number,
  fromGroupField: string,
  fromGroupId: number | null,
): Promise<void> {
  if (fromGroupField !== '' && fromGroupField !== 'classid' && fromGroupField !== 'rankid') {
    throw new Error(`Invalid fromGroupField: ${fromGroupField}`);
  }
  const name = await db.value<string>('SELECT name FROM Partitions WHERE partitionid = :div_id', { div_id: divId }) ?? '';
  let classid: number;
  let rankid: number;
  if (groupField === 'classid') {
    if (groupId < 0) groupId = await findOrCreateClass(db, name);
    classid = groupId;
    rankid = await findOrCreateRank(db, name, groupId);
  } else {
    if (groupId < 0) groupId = await findOrCreateRank(db, name, -groupId);
    rankid = groupId;
    classid = (await db.value<number>('SELECT classid FROM Ranks WHERE rankid = :group_id', { group_id: groupId }))!;
  }
  // Roster entries for these racers are rebuilt below by fillInMissingRosterEntries().
  await db.run(
    'DELETE FROM Roster WHERE racerid IN (SELECT racerid FROM RegistrationInfo WHERE partitionid = :div_id)',
    { div_id: divId },
  );
  await db.run('UPDATE Partitions SET rankid = :rankid WHERE partitionid = :partitionid', { rankid, partitionid: divId });
  let sql = 'UPDATE RegistrationInfo SET classid = :classid, rankid = :rankid WHERE partitionid = :div_id';
  const params: Record<string, number | string | null> = { classid, rankid, div_id: divId };
  if (fromGroupField !== '') {
    sql += ` AND ${fromGroupField} = :from_group_id`;
    params.from_group_id = fromGroupId;
  }
  await db.run(sql, params);
  await fillInMissingRosterEntries(db);
  await recordActionPartitionStructure(db, groupFormationRule(settings) === 'one-group');
}

export async function moveRank(db: TypedDb, settings: Settings, rankid: number, targetClassid: number): Promise<void> {
  let classid = targetClassid;
  if (classid < 0) {
    const rankname = await db.value<string>('SELECT rank FROM Ranks WHERE rankid = :rankid', { rankid }) ?? '';
    classid = await createClass(db, await chooseUnusedClassName(db, rankname));
  }
  await db.run(
    'UPDATE Ranks SET classid = :classid, sortorder = 1 + (SELECT COUNT(*) FROM Ranks WHERE classid = :classid2)'
    + ' WHERE rankid = :rankid',
    { classid, classid2: classid, rankid },
  );
  await db.run('UPDATE RegistrationInfo SET classid = :classid WHERE rankid = :rankid', { classid, rankid });
  await db.run(
    'UPDATE Roster SET roundid = (SELECT roundid FROM Rounds WHERE classid = :classid AND round = 1),'
    + ' classid = :classid2 WHERE racerid IN'
    + ' (SELECT racerid FROM RegistrationInfo WHERE rankid = :rankid) AND roundid IN (SELECT roundid FROM Rounds WHERE round = 1)',
    { classid, classid2: classid, rankid },
  );
  await cleanUpEmptyClassesAndRanks(db, settings);
  await recordActionPartitionStructure(db, groupFormationRule(settings) === 'one-group');
}

interface ClassRow extends Record<string, unknown> {
  classid: number;
  class: string;
  rankid: number | null;
  rank: string | null;
  ntrophies: number;
  constituents: string;
  rankids: string;
  rank_ntrophies: number | null;
  nclass: number;
  nrank: number;
  nrounds: number;
}

interface ClassInfo {
  classid: number;
  name: string;
  ntrophies: number;
  constituents: string;
  rankids: string;
  count: number;
  nrounds_with_results: number;
  ranks: { rankid: number; name: string; count: number; ntrophies: number }[];
}

async function allClasses(db: TypedDb): Promise<ClassInfo[]> {
  const rows = await db.all<ClassRow>(
    'SELECT Classes.classid, class, rankid, rank, Classes.ntrophies, constituents, rankids,'
    + ' Ranks.ntrophies AS rank_ntrophies,'
    + ' (SELECT COUNT(*) FROM RegistrationInfo WHERE RegistrationInfo.classid = Classes.classid) AS nclass,'
    + ' (SELECT COUNT(*) FROM RegistrationInfo WHERE RegistrationInfo.rankid = Ranks.rankid) AS nrank,'
    + ' (SELECT COUNT(*) FROM Rounds'
    + '     WHERE Rounds.classid = Classes.classid'
    + '       AND (SELECT COUNT(*) FROM RaceChart'
    + '             WHERE RaceChart.roundid = Rounds.roundid'
    + '               AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)) > 0) AS nrounds'
    + ' FROM Classes LEFT JOIN Ranks ON Classes.classid = Ranks.classid'
    + ' ORDER BY Classes.sortorder, Ranks.sortorder, class, rank, Classes.classid, Ranks.rankid',
  );
  const classes: ClassInfo[] = [];
  let current: ClassInfo | undefined;
  for (const row of rows) {
    if (!current || row.classid !== current.classid) {
      current = {
        classid: row.classid,
        name: row.class,
        ntrophies: row.ntrophies,
        constituents: row.constituents ?? '',
        rankids: row.rankids ?? '',
        count: row.nclass,
        nrounds_with_results: row.nrounds,
        ranks: [],
      };
      classes.push(current);
    }
    if (row.rankid !== null && row.rankid !== 0) {
      current.ranks.push({
        rankid: row.rankid,
        name: row.rank ?? '',
        count: row.nrank,
        ntrophies: row.rank_ntrophies ?? -1,
      });
    }
  }
  return classes;
}

async function rankClasses(db: TypedDb): Promise<Map<string, { classid: number; class: string }>> {
  const ranks = new Map<string, { classid: number; class: string }>();
  for (const row of await db.all<{ classid: number; class: string; rankid: number | null; rank: string | null }>(
    'SELECT Classes.classid, class, rankid, rank FROM Classes'
    + ' LEFT JOIN Ranks ON Classes.classid = Ranks.classid'
    + ' ORDER BY Classes.sortorder, Ranks.sortorder, class, rank, Classes.classid, Ranks.rankid',
  )) {
    if (row.rankid !== null && row.rankid !== undefined) {
      ranks.set(String(row.rankid), { classid: row.classid, class: row.class });
    }
  }
  return ranks;
}

export async function jsonAllClasses(db: TypedDb): Promise<Record<string, unknown>[]> {
  const all = await allClasses(db);
  const classesById = new Map<string, ClassInfo>();
  const ranksById = new Map<string, ClassInfo['ranks'][number]>();
  for (const c of all) {
    classesById.set(String(c.classid), c);
    for (const r of c.ranks) ranksById.set(String(r.rankid), r);
  }
  const rankInfo = all.some((c) => c.rankids !== '' && c.rankids !== '0') ? await rankClasses(db) : undefined;
  return all.map((c) => {
    const cl: Record<string, unknown> = {
      classid: c.classid,
      count: c.count,
      nrounds: c.nrounds_with_results,
      ntrophies: c.ntrophies,
      name: c.name,
    };
    const hasRankIds = c.rankids !== '' && c.rankids !== '0';
    if (hasRankIds) cl['aggregate-by-subgroup'] = true;
    cl.subgroups = c.ranks.map((r) => ({
      rankid: r.rankid,
      count: r.count,
      ntrophies: r.ntrophies,
      name: r.name,
    }));
    if (c.constituents !== '' && c.constituents !== '0') {
      cl.constituents = c.constituents.split(',').map((id) => ({
        classid: Number(id),
        name: classesById.get(id)?.name ?? null,
      }));
    }
    if (hasRankIds) {
      cl['constituent-ranks'] = c.rankids.split(',').map((r) => ({
        rankid: Number(r),
        name: ranksById.get(r)?.name ?? null,
        classid: rankInfo!.get(r)?.classid ?? null,
        class: rankInfo!.get(r)?.class ?? null,
      }));
    }
    return cl;
  });
}

export async function jsonPartitions(db: TypedDb): Promise<Record<string, unknown>[]> {
  const rows = await db.all<{
    partitionid: number; name: string; rankid: number; classid: number; sortorder: number; count: number;
  }>(
    'SELECT partitionid, Partitions.name AS name, rankid, classid, Partitions.sortorder AS sortorder,'
    + ' (SELECT COUNT(*) FROM RegistrationInfo WHERE partitionid = Partitions.partitionid) AS count'
    + ' FROM Partitions JOIN Ranks USING (rankid) JOIN Classes USING (classid) ORDER BY sortorder, partitionid',
  );
  const partitions: Record<string, unknown>[] = [];
  let last = -1;
  for (const row of rows) {
    if (row.partitionid !== last) {
      partitions.push({
        partitionid: row.partitionid,
        name: row.name,
        sortorder: row.sortorder,
        count: row.count,
        classids: [row.classid],
        rankids: [row.rankid],
      });
      last = row.partitionid;
    }
  }
  return partitions;
}

export interface AggregateClass {
  classid: number;
  class: string;
  constituents: string[];
  rankids: string[];
  durable: number;
  ntrophies: number;
}

/** aggregate_classes(), in the database's sort order. */
export async function aggregateClasses(db: TypedDb): Promise<AggregateClass[]> {
  const byId = new Map<number, AggregateClass>();
  for (const cl of await db.all<{
    classid: number; class: string; constituents: string; rankids: string; durable: number; ntrophies: number;
  }>("SELECT classid, class, constituents, rankids, durable, ntrophies FROM Classes WHERE constituents > '' ORDER BY sortorder")) {
    byId.set(cl.classid, {
      classid: cl.classid,
      class: cl.class,
      constituents: (cl.constituents ?? '').split(',').filter((x) => x.length > 0),
      rankids: (cl.rankids ?? '').split(',').filter((x) => x.length > 0),
      durable: cl.durable,
      ntrophies: cl.ntrophies,
    });
  }
  return [...byId.values()];
}

export async function nonracingAggregateClassids(db: TypedDb): Promise<number[]> {
  return (await db.all<{ classid: number }>(
    'SELECT classid FROM Classes WHERE NOT EXISTS(SELECT 1 FROM Rounds WHERE Rounds.classid = Classes.classid)',
  )).map((r) => r.classid);
}
