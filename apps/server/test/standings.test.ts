import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Settings } from '../src/db/settings.ts';
import { schemaDb } from './test-db.ts';
import { TypedDb } from '../src/db/typed-db.ts';
import { createAggregateClass, createClass } from '../src/domain/groups.ts';
import { findOrCreateRank, insertNewRacer } from '../src/domain/racers.ts';
import {
  StandingsOracle,
  sqlScoringExpression,
  stkeyFullField,
  stkeyQual,
  stkeyRound,
  stkeyRoundSubgroup,
} from '../src/domain/standings.ts';
import {
  classAndRankKeysJson,
  idMapJson,
  standingsCatalog,
  standingsCatalogJson,
  standingsTable,
} from '../src/domain/standings-table.ts';

async function openTestDb(): Promise<{ db: TypedDb; settings: Settings }> {
  return await schemaDb();
}

async function addHeatResult(
  db: TypedDb,
  roundid: number,
  heat: number,
  lane: number,
  racerid: number,
  finishtime: number | null,
  finishplace: number | null,
): Promise<void> {
  await db.run(
    'INSERT INTO RaceChart(roundid, heat, lane, racerid, finishtime, finishplace, completed)'
    + " VALUES(:roundid, :heat, :lane, :racerid, :finishtime, :finishplace, '2026-01-01 00:00:00')",
    { roundid, heat, lane, racerid, finishtime, finishplace },
  );
}

async function insertPassedRacer(
  db: TypedDb,
  values: Parameters<typeof insertNewRacer>[1],
): Promise<number> {
  const racerid = await insertNewRacer(db, values, () => {});
  await db.run('UPDATE RegistrationInfo SET passedinspection = 1 WHERE racerid = :racerid', { racerid });
  return racerid;
}

test('StandingsOracle handles ties, drop-slowest, and best-heat scoring', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 3);
    const classid = await createClass(db, 'Tigers');
    const rankid = await findOrCreateRank(db, 'Tigers', classid, false);
    const roundid = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :classid', { classid }))!;
    const r1 = await insertPassedRacer(db, { firstname: 'Alice', lastname: 'Adams', carnumber: 101, classid, rankid });
    const r2 = await insertPassedRacer(db, { firstname: 'Bob', lastname: 'Brown', carnumber: 102, classid, rankid });
    const r3 = await insertPassedRacer(db, { firstname: 'Cara', lastname: 'Clark', carnumber: 103, classid, rankid });

    // r1: 3.0, 3.5, 4.0 (avg 3.5, drop-slowest 3.25, best 3.0)
    // r2: 3.25, 3.25, 4.5 (avg 3.6667, drop-slowest 3.25 -> ties r1!, best 3.25)
    // r3: 3.5, 3.75, 4.0 (avg 3.75, drop-slowest 3.625, best 3.5)
    await addHeatResult(db, roundid, 1, 1, r1, 3.0, 1);
    await addHeatResult(db, roundid, 1, 2, r2, 3.25, 2);
    await addHeatResult(db, roundid, 1, 3, r3, 3.5, 3);
    await addHeatResult(db, roundid, 2, 1, r1, 3.5, 2);
    await addHeatResult(db, roundid, 2, 2, r2, 3.25, 1);
    await addHeatResult(db, roundid, 2, 3, r3, 3.75, 3);
    await addHeatResult(db, roundid, 3, 1, r1, 4.0, 2);
    await addHeatResult(db, roundid, 3, 2, r2, 4.5, 3);
    await addHeatResult(db, roundid, 3, 3, r3, 4.0, 1);

    // Default scoring = 0 (average)
    const avgOracle = await StandingsOracle.load(db, settings);
    assert.deepEqual(avgOracle.awardLadderFullField(), [[r1], [r2], [r3]]);
    assert.equal(avgOracle.resultSummary[0].outcome?.get(stkeyRound(roundid)), 1);

    // Drop slowest (scoring = 1): r1 and r2 tie at 3.1
    await settings.set('scoring', 1);
    const dropOracle = await StandingsOracle.load(db, settings);
    assert.deepEqual(dropOracle.awardLadderFullField(), [[r1, r2], [], [r3]]);
    assert.equal(dropOracle.resultSummary[0].outcome?.get(stkeyRound(roundid)), 'T1');
    assert.equal(dropOracle.resultSummary[1].outcome?.get(stkeyRound(roundid)), 'T1');
    assert.equal(dropOracle.resultSummary[2].outcome?.get(stkeyRound(roundid)), 3);

    // Best heat (scoring = 2): r1 (3.0) beats r2 (3.1) beats r3 (3.5)
    await settings.set('scoring', 2);
    const bestOracle = await StandingsOracle.load(db, settings);
    assert.deepEqual(bestOracle.awardLadderFullField(), [[r1], [r2], [r3]]);
    assert.ok(Math.abs((bestOracle.resultSummary[0].best ?? 0) - 3.0) < 1e-9);
  } finally {
  }
});

test('StandingsOracle and standingsTable support points racing', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 3);
    await settings.set('use-points', 1);
    await settings.set('scoring', 0);
    const classid = await createClass(db, 'Bears');
    const rankid = await findOrCreateRank(db, 'Bears', classid, false);
    const roundid = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :classid', { classid }))!;
    const r1 = await insertPassedRacer(db, { firstname: 'Dan', lastname: 'Davis', carnumber: 201, classid, rankid });
    const r2 = await insertPassedRacer(db, { firstname: 'Eve', lastname: 'Evans', carnumber: 202, classid, rankid });

    await addHeatResult(db, roundid, 1, 1, r1, null, 1);
    await addHeatResult(db, roundid, 1, 2, r2, null, 2);
    await addHeatResult(db, roundid, 2, 1, r1, null, 1);
    await addHeatResult(db, roundid, 2, 2, r2, null, 2);

    assert.equal(sqlScoringExpression(settings, 'finishtime', 'finishplace'), 'SUM(CAST(finishplace AS DOUBLE PRECISION))/COUNT(*)');
    assert.equal(sqlScoringExpression(settings, 'finishtime', 'finishplace', 'postgres'),
      'sqlite_sum(CAST(finishplace AS DOUBLE PRECISION))/COUNT(*)');
    const oracle = await StandingsOracle.load(db, settings);
    assert.equal(oracle.usePoints, true);
    // lanes1 = 4; r1 has 2 heats of 1st => 4*2 - 2 = 6 points
    assert.equal(oracle.resultSummary[0].racerid, r1);
    assert.equal(oracle.resultSummary[0].avg, 6);
    assert.equal(oracle.resultSummary[0].best, 1);

    const tableHtml = await standingsTable(oracle, db, settings);
    assert.ok(tableHtml.includes('Points (1st = 3)'));
    assert.ok(tableHtml.includes('<td>6</td><td>1st</td><td>1st</td>'));
  } finally {
  }
});

test('StandingsOracle handles aggregate rollups, subgroups, and ineligible footnotes', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 2);
    await settings.set('use-subgroups', 1);
    const c1 = await createClass(db, 'Wolves');
    const rk1 = await findOrCreateRank(db, 'Den 1', c1, false);
    const rk2 = await findOrCreateRank(db, 'Den 2', c1, false);
    const c2 = await createClass(db, 'Bears');
    const rk3 = await findOrCreateRank(db, 'Den 3', c2, false);
    const aggId = await createAggregateClass(db, 'Grand Finals', [c1, c2], [rk1, rk3], 1);

    const round1 = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :classid', { classid: c1 }))!;
    const round2 = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :classid', { classid: c2 }))!;
    const r1 = await insertPassedRacer(db, { firstname: 'A', lastname: 'One', carnumber: 1, carname: 'Comet', classid: c1, rankid: rk1 });
    const r2 = await insertPassedRacer(db, { firstname: 'B', lastname: 'Two', carnumber: 2, classid: c1, rankid: rk2 });
    const r3 = await insertPassedRacer(db, { firstname: 'C', lastname: 'Three', carnumber: 3, classid: c2, rankid: rk3 });
    const rExcl = await insertPassedRacer(db, { firstname: 'X', lastname: 'Excluded', carnumber: 9, classid: c1, rankid: rk1, exclude: true });

    for (const [rnd, cid, rid] of [
      [round1, c1, r1],
      [round1, c1, r2],
      [round1, c1, rExcl],
      [round2, c2, r3],
    ] as const) {
      await db.run('INSERT INTO Roster(roundid, classid, racerid) VALUES(:roundid, :classid, :racerid)', { roundid: rnd, classid: cid, racerid: rid });
    }

    await addHeatResult(db, round1, 1, 1, r1, 3.1, 1);
    await addHeatResult(db, round1, 1, 2, r2, 3.0, 2);
    await addHeatResult(db, round2, 1, 1, r3, 2.9, 1);

    const oracle = await StandingsOracle.load(db, settings);
    // rk2 is excluded from aggId because aggId has rankids = [rk1, rk3]
    assert.deepEqual(oracle.allStandings.get(stkeyQual(aggId)), [[r3], [r1]]);
    assert.deepEqual(oracle.allStandings.get(stkeyRoundSubgroup(round1, rk1)), [[r1]]);
    assert.deepEqual(oracle.allStandings.get(stkeyRoundSubgroup(round1, rk2)), [[r2]]);
    assert.equal(oracle.classKey(aggId), stkeyQual(aggId));
    assert.equal(oracle.rankKey(rk1), stkeyRoundSubgroup(round1, rk1));

    const catalog = standingsCatalog(oracle, settings);
    assert.ok(catalog.some((e) => e.key === stkeyFullField() && e.presentation === 'ff'));
    assert.ok(catalog.some((e) => e.key === stkeyQual(aggId) && e.name === 'Grand Finals'));
    const catalogJson = JSON.parse(standingsCatalogJson(oracle, settings)) as { name: string; key: string; presentation: string }[];
    assert.equal(catalogJson.length, catalog.length);

    const table = await standingsTable(oracle, db, settings);
    assert.ok(table.includes('<th>Car Name</th>'));
    assert.ok(table.includes('<td>Comet</td>'));
    assert.ok(table.includes('Results for 1 ineligible racer not shown'));

    const [ck, rk] = classAndRankKeysJson(oracle);
    assert.ok(ck.startsWith('{'));
    assert.ok(rk.startsWith('{'));
  } finally {
  }
});

test('idMapJson formats 0..n-1 keys as array and non-sequential keys as object', () => {
  assert.equal(idMapJson([[0, 'a'], [1, null], [2, 'c']]), '["a",null,"c"]');
  assert.equal(idMapJson([[1, 'st-r1'], [3, 'st-r3']]), '{"1":"st-r1","3":"st-r3"}');
});
