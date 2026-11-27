import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Settings } from '../src/db/settings.ts';
import { schemaDb } from './test-db.ts';
import { TypedDb } from '../src/db/typed-db.ts';
import {
  aggregateClasses,
  cleanUpEmptyClassesAndRanks,
  createAggregateClass,
  createClass,
  deleteClass,
  formGroupsByRule,
  jsonAllClasses,
  movePartition,
  nonracingAggregateClassids,
  reorderPartitions,
  useGroups,
} from '../src/domain/groups.ts';
import { findOrCreatePartition, insertNewRacer } from '../src/domain/racers.ts';

async function openTestDb(): Promise<{ db: TypedDb; settings: Settings }> {
  return await schemaDb();
}

test('createClass creates class, increments sortorder, and optionally creates round 1', async () => {
  const { db } = await openTestDb();
  try {
    const lionsId = await createClass(db, 'Lions');
    const tigersId = await createClass(db, 'Tigers', false);

    assert.equal(await useGroups(db), true);
    const rows = await db.all<{ classid: number; class: string; sortorder: number }>(
      'SELECT classid, class, sortorder FROM Classes ORDER BY sortorder',
    );
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { classid: lionsId, class: 'Lions', sortorder: 1 },
      { classid: tigersId, class: 'Tigers', sortorder: 2 },
    ]);

    const rounds = await db.all<{ classid: number; round: number }>('SELECT classid, round FROM Rounds');
    assert.deepEqual(rounds.map((r) => ({ ...r })), [{ classid: lionsId, round: 1 }]);
  } finally {
  }
});

test('createAggregateClass populates ConstituentClasses and aggregate queries', async () => {
  const { db } = await openTestDb();
  try {
    const c1 = await createClass(db, 'Lions');
    const c2 = await createClass(db, 'Tigers');
    const aggId = await createAggregateClass(db, 'Grand Finals', [c1, c2], [], 1);

    const antes = await db.all<{ antecedent: number; dependent: number }>(
      'SELECT antecedent, dependent FROM ConstituentClasses ORDER BY antecedent',
    );
    assert.deepEqual(antes.map((r) => ({ ...r })), [
      { antecedent: c1, dependent: aggId },
      { antecedent: c2, dependent: aggId },
    ]);

    const agg = await aggregateClasses(db);
    assert.equal(agg.length, 1);
    assert.equal(agg[0]!.classid, aggId);
    assert.deepEqual(agg[0]!.constituents, [String(c1), String(c2)]);
    assert.equal(agg[0]!.durable, 1);

    assert.deepEqual(await nonracingAggregateClassids(db), [aggId]);

    const json = await jsonAllClasses(db);
    assert.equal(json.length, 3);
    const aggJson = json.find((c) => c.classid === aggId);
    assert.ok(aggJson);
    assert.deepEqual(aggJson.constituents, [
      { classid: c1, name: 'Lions' },
      { classid: c2, name: 'Tigers' },
    ]);
  } finally {
  }
});

test('deleteClass cascades to ranks, rounds, roster, racechart, awards, playlist, and full-field-calc', async () => {
  const { db, settings } = await openTestDb();
  try {
    const c1 = await createClass(db, 'Lions');
    const round1 = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :c1', { c1 }))!;
    await db.run('INSERT INTO Ranks(rank, classid, sortorder) VALUES(:rank, :c1, 1)', { rank: 'Lions', c1 });
    const rank1 = (await db.value<number>('SELECT rankid FROM Ranks WHERE classid = :c1', { c1 }))!;
    await db.run('INSERT INTO Partitions(name, rankid, sortorder) VALUES(:name, :rank1, 1)', { name: 'Lions', rank1 });
    await db.run('INSERT INTO Roster(roundid, classid, racerid) VALUES(:round1, :c1, 99)', { round1, c1 });
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid) VALUES(:round1, 1, 1, 99)', { round1 });
    await db.run('INSERT INTO Awards(awardname, awardtypeid, classid) VALUES(:name, 1, :c1)', { name: 'Best', c1 });
    await db.run('INSERT INTO Playlist(seq, classid, round) VALUES(1, :c1, 1)', { c1 });
    await settings.set('full-field-calc', String(c1));

    await deleteClass(db, c1);

    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Classes WHERE classid = :c1', { c1 }), 0);
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Ranks WHERE classid = :c1', { c1 }), 0);
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Rounds WHERE classid = :c1', { c1 }), 0);
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Roster WHERE roundid = :round1', { round1 }), 0);
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :round1', { round1 }), 0);
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Awards WHERE classid = :c1', { c1 }), 0);
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Playlist WHERE classid = :c1', { c1 }), 0);
    assert.equal((await Settings.load(db)).get('full-field-calc'), undefined);
  } finally {
  }
});

test('formGroupsByRule switches between one-group, by-partition, and leaves custom untouched', async () => {
  const { db } = await openTestDb();
  try {
    const p1 = await findOrCreatePartition(db, 'Lions');
    const p2 = await findOrCreatePartition(db, 'Tigers');
    await insertNewRacer(db, { firstname: 'A', lastname: 'One', partitionid: p1 }, () => {});
    await insertNewRacer(db, { firstname: 'B', lastname: 'Two', partitionid: p2 }, () => {});

    await formGroupsByRule(db, 'one-group');
    let classes = await db.all<{ classid: number; class: string }>('SELECT classid, class FROM Classes');
    assert.equal(classes.length, 1);
    assert.equal(classes[0]!.class, 'All Racers');
    let ranks = await db.all<{ rank: string; classid: number }>('SELECT rank, classid FROM Ranks ORDER BY sortorder');
    assert.deepEqual(ranks.map((r) => ({ ...r })), [
      { rank: 'Lions', classid: classes[0]!.classid },
      { rank: 'Tigers', classid: classes[0]!.classid },
    ]);

    // custom is a no-op
    await formGroupsByRule(db, 'custom');
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Classes'), 1);

    await formGroupsByRule(db, 'by-partition');
    classes = await db.all<{ classid: number; class: string }>('SELECT classid, class FROM Classes ORDER BY sortorder');
    assert.deepEqual(
      classes.map((c) => c.class),
      ['Lions', 'Tigers'],
    );
    ranks = await db.all<{ rank: string; classid: number }>('SELECT rank, classid FROM Ranks ORDER BY sortorder');
    assert.equal(ranks.length, 2);
  } finally {
  }
});

test('cleanUpEmptyClassesAndRanks deletes empty ranks/classes but preserves aggregate antecedents', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('group-formation-rule', 'by-partition');
    const c1 = await createClass(db, 'Antecedent');
    const c2 = await createClass(db, 'Empty');
    // Two ranks in c1, neither referenced by Partitions
    await db.run('INSERT INTO Ranks(rank, classid, sortorder) VALUES(:r, :c1, 1)', { r: 'First', c1 });
    await db.run('INSERT INTO Ranks(rank, classid, sortorder) VALUES(:r, :c1, 2)', { r: 'Second', c1 });
    const firstRankId = (await db.value<number>('SELECT MIN(rankid) FROM Ranks WHERE classid = :c1', { c1 }))!;
    // One empty rank in c2
    await db.run('INSERT INTO Ranks(rank, classid, sortorder) VALUES(:r, :c2, 1)', { r: 'EmptyRank', c2 });

    await createAggregateClass(db, 'Finals', [c1], [], 1);

    await cleanUpEmptyClassesAndRanks(db, settings);

    // First rank of aggregate antecedent c1 is preserved; second rank is deleted
    const c1Ranks = await db.all<{ rankid: number }>('SELECT rankid FROM Ranks WHERE classid = :c1', { c1 });
    assert.deepEqual(c1Ranks.map((r) => ({ ...r })), [{ rankid: firstRankId }]);
    // Empty class c2 (not an antecedent) is deleted
    assert.equal(await db.value<number>('SELECT COUNT(*) FROM Classes WHERE classid = :c2', { c2 }), 0);
  } finally {
  }
});

test('movePartition moves racers to target class or new class and rebuilds roster', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('group-formation-rule', 'custom');
    const p1 = await findOrCreatePartition(db, 'Lions');
    const p2 = await findOrCreatePartition(db, 'Tigers');
    const r1 = await insertNewRacer(db, { firstname: 'A', lastname: 'One', partitionid: p1 }, () => {});
    await insertNewRacer(db, { firstname: 'B', lastname: 'Two', partitionid: p2 }, () => {});

    const tigersClassId = (await db.value<number>('SELECT classid FROM Classes WHERE class = :c', { c: 'Tigers' }))!;
    await movePartition(db, settings, p1, 'classid', tigersClassId, '', null);

    const reg = await db.one<{ classid: number }>('SELECT classid FROM RegistrationInfo WHERE racerid = :r1', { r1 });
    assert.equal(reg?.classid, tigersClassId);

    const tigersRoundId = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :c', { c: tigersClassId }))!;
    const rosterCount = await db.value<number>(
      'SELECT COUNT(*) FROM Roster WHERE roundid = :roundid AND racerid = :racerid',
      { roundid: tigersRoundId, racerid: r1 },
    );
    assert.equal(rosterCount, 1);
  } finally {
  }
});

test('reorderPartitions renumbers Partitions.sortorder by Classes.sortorder then Ranks.sortorder', async () => {
  const { db } = await openTestDb();
  try {
    const p1 = await findOrCreatePartition(db, 'Alpha');
    const p2 = await findOrCreatePartition(db, 'Beta');
    const c1 = (await db.value<number>('SELECT classid FROM Classes WHERE class = :c', { c: 'Alpha' }))!;
    const c2 = (await db.value<number>('SELECT classid FROM Classes WHERE class = :c', { c: 'Beta' }))!;

    // Reverse class sortorder
    await db.run('UPDATE Classes SET sortorder = 1 WHERE classid = :c2', { c2 });
    await db.run('UPDATE Classes SET sortorder = 2 WHERE classid = :c1', { c1 });

    await reorderPartitions(db);

    const orders = await db.all<{ partitionid: number; sortorder: number }>(
      'SELECT partitionid, sortorder FROM Partitions ORDER BY sortorder',
    );
    assert.deepEqual(orders.map((r) => ({ ...r })), [
      { partitionid: p2, sortorder: 1 },
      { partitionid: p1, sortorder: 2 },
    ]);
  } finally {
  }
});
