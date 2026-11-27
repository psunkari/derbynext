import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Settings } from '../src/db/settings.ts';
import { schemaDb } from './test-db.ts';
import { TypedDb } from '../src/db/typed-db.ts';
import { criticalFValue, formatSeconds, laneBias } from '../src/domain/lane-bias.ts';

async function openTestDb(): Promise<{ db: TypedDb; settings: Settings }> {
  return await schemaDb();
}

async function insertRun(db: TypedDb, heat: number, lane: number, finishtime: number): Promise<void> {
  await db.run(
    "INSERT INTO RaceChart(roundid, heat, lane, racerid, finishtime, completed) VALUES(1, :heat, :lane, :racerid, :finishtime, '2026-01-01')",
    { heat, lane, racerid: lane, finishtime },
  );
}

test('criticalFValue indexes df1 - 1 and uses df2 floor row', () => {
  assert.equal(criticalFValue(0, 10), null);
  assert.equal(criticalFValue(1, 10), 3.2850);
  assert.equal(criticalFValue(2, 10), 2.9245);
  assert.equal(criticalFValue(7, 30), 1.9269);
  // df2 = 35 falls back to df2 = 30
  assert.equal(criticalFValue(3, 35), 2.2761);
  // Past 7 df1 columns (more than 8 lanes)
  assert.equal(criticalFValue(8, 10), null);
});

test('laneBias includes the last lane in ANOVA calculations and detects bias', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 3);
    // Lanes 1 and 2 have identical means (3.000); lane 3 is much slower (4.000).
    // With the legacy perLane bug, lane 3 was skipped and lane 2 was counted twice,
    // yielding fStatistic = 0. With the fix, lane 3 is included and biased = true.
    for (let h = 1; h <= 4; h++) {
      await insertRun(db, h, 1, 3.00 + (h % 2) * 0.02);
      await insertRun(db, h, 2, 3.00 + (h % 2) * 0.02);
      await insertRun(db, h, 3, 4.00 + (h % 2) * 0.02);
    }

    const result = await laneBias(db, settings);
    assert.equal(result.lanes.length, 3);
    assert.ok(result.verdict);
    assert.equal(result.verdict.df1, 2);
    assert.equal(result.verdict.df2, 9); // 12 finished - 3 lanes
    assert.equal(result.verdict.criticalValue, 3.0065);
    assert.ok(result.verdict.fStatistic > 100);
    assert.equal(result.verdict.biased, true);
  } finally {
  }
});

test('laneBias counts DNFs >= 9.9, handles noVariation, and returns no verdict when insufficient data', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 2);
    assert.equal((await laneBias(db, settings)).verdict, undefined);

    // All identical times -> noVariation
    await insertRun(db, 1, 1, 3.25);
    await insertRun(db, 2, 1, 3.25);
    await insertRun(db, 1, 2, 3.25);
    await insertRun(db, 2, 2, 3.25);
    // Add a DNF on lane 2 (excluded from ANOVA, counted in dnfs)
    await insertRun(db, 3, 2, 9.95);

    const res = await laneBias(db, settings);
    assert.equal(res.noVariation, true);
    assert.equal(res.verdict, undefined);
    assert.equal(res.lanes[1].runs, 3);
    assert.equal(res.lanes[1].dnfs, 1);
  } finally {
  }
});

test('formatSeconds uses finish-formatting setting', async () => {
  const { settings } = await openTestDb();
  try {
    assert.equal(formatSeconds(settings, 3.1), '3.100');
    await settings.set('finish-formatting', '%.4f');
    assert.equal(formatSeconds(settings, 3.1), '3.1000');
  } finally {
  }
});
