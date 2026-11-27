// Racing on autopilot: one Start Racing runs every group, waiting for a group still checking in.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqlDateTime } from '../src/db/typed-db.ts';
import { schemaDb } from './test-db.ts';
import { startAutopilot, waitingWave } from '../src/domain/autopilot.ts';
import { applyPlan } from '../src/domain/plan.ts';
import { insertNewRacer } from '../src/domain/racers.ts';
import type { RacingContext } from '../src/domain/racing.ts';
import { advanceHeat, getRacingState, getRunningRound } from '../src/domain/racing.ts';

async function setUp() {
  const { db, settings } = await schemaDb();
  await applyPlan(db, settings, { club: 'cub-scouts', event: 'Derby', lanes: 4, timer: 'this-computer',
    groups: ['Lions', 'Tigers', 'Wolves'], runsPerLane: 1, scoring: 'times', groupTrophies: 3, overallTrophies: 3 });
  const add = async (group: string, n: number, checkedIn: number) => {
    for (let i = 0; i < n; ++i) {
      const id = await insertNewRacer(db, { firstname: `${group}${i}`, lastname: 'X', partition: group }, () => {});
      if (i < checkedIn) await db.run('UPDATE RegistrationInfo SET passedinspection = 1 WHERE racerid = :id', { id });
    }
  };
  await add('Lions', 4, 4);
  await add('Tigers', 3, 2);
  // Wolves has nobody: skipped
  const ctx: RacingContext = { db, settings, replay: { start: async () => {}, cancel: async () => {} } };
  return { db, settings, ctx };
}

/** Finishes the current heat as a timer would, and moves on. */
async function raceHeat(ctx: RacingContext): Promise<void> {
  const now = await getRunningRound(ctx.db, ctx.settings);
  await ctx.db.run("UPDATE RaceChart SET finishtime = 2.5 + lane / 10.0, completed = :now WHERE roundid = :r AND heat = :h",
    { r: now.roundid as number, h: now.heat as number, now: sqlDateTime() });
  await advanceHeat(ctx, now, 'next', false);
}

const group = async (ctx: RacingContext) => await ctx.db.value<string>('SELECT class FROM Classes WHERE classid = :c',
  { c: (await getRunningRound(ctx.db, ctx.settings)).classid as number });

test('Start Racing races a group, waits for the next to check in, and finishes', async () => {
  const { db, settings, ctx } = await setUp();
  assert.deepEqual(await startAutopilot(ctx), { status: 'racing' });
  assert.equal(await group(ctx), 'Lions');
  assert.equal(Number(await db.value('SELECT COUNT(*) FROM Playlist')), 3);
  for (let i = 0; i < 4; ++i) await raceHeat(ctx);
  // Lions done; Tigers have 2 of 3 checked in
  assert.equal(getRacingState(settings), false);
  assert.deepEqual((await waitingWave(db, settings))?.group, 'Tigers');
  assert.equal((await startAutopilot(ctx)).status, 'waiting');
  assert.deepEqual(await startAutopilot(ctx, true), { status: 'racing' });
  assert.equal(await group(ctx), 'Tigers');
  assert.equal(await waitingWave(db, settings), null);
  let guard = 0;
  while (getRacingState(settings) && guard++ < 10) await raceHeat(ctx);
  assert.deepEqual(await startAutopilot(ctx), { status: 'done' });
});

test('a group that is all checked in starts by itself', async () => {
  const { db, settings, ctx } = await setUp();
  await db.run('UPDATE RegistrationInfo SET passedinspection = 1');
  await startAutopilot(ctx);
  for (let i = 0; i < 4; ++i) await raceHeat(ctx);
  assert.equal(getRacingState(settings), true);
  assert.equal(await group(ctx), 'Tigers');
});

test('a time far from the usual holds the heat for keep or rerun', async () => {
  const { holdIfSuspect, heatToCheck, rerunHeldHeat } = await import('../src/domain/autopilot.ts');
  const { db, settings, ctx } = await setUp();
  await db.run('UPDATE RegistrationInfo SET passedinspection = 1');
  await startAutopilot(ctx);
  // Three ordinary heats give 12 usual times
  for (let i = 0; i < 3; ++i) await raceHeat(ctx);
  const now = await getRunningRound(db, settings);
  const [r, hh] = [Number(now.roundid), Number(now.heat)];
  await db.run("UPDATE RaceChart SET finishtime = CASE lane WHEN 2 THEN 7.2 ELSE 2.6 END, completed = :now WHERE roundid = :r AND heat = :hh", { r, hh, now: sqlDateTime() });
  assert.equal(await holdIfSuspect(db, settings, r, hh), true);
  assert.deepEqual(heatToCheck(settings)?.lanes.map((l) => [l.lane, l.time]), [[2, 7.2]]);
  assert.equal(await rerunHeldHeat(ctx), true);
  assert.equal(heatToCheck(settings), null);
  assert.equal(Number(await db.value('SELECT COUNT(*) FROM RaceChart WHERE roundid = :r AND heat = :hh AND finishtime IS NULL', { r, hh })), 4);
  assert.equal(getRacingState(settings), true);
  // An ordinary heat isn't held
  await db.run("UPDATE RaceChart SET finishtime = 2.6 + lane / 10.0, completed = :now WHERE roundid = :r AND heat = :hh", { r, hh, now: sqlDateTime() });
  assert.equal(await holdIfSuspect(db, settings, r, hh), false);
});
