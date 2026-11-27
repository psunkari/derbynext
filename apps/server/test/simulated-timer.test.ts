// The simulated timer races staged heats through the same conversation real
// timer software has with the server, and steps aside for a real timer.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sqlitePath } from '../src/app-context.ts';
import { raceDb } from '../src/db/race-db.ts';
import { Settings } from '../src/db/settings.ts';
import type { TypedDb } from '../src/db/typed-db.ts';
import {
  DEFAULT_SIMULATED_TIMER, SimulatedTimer, finishedFields, raceTimes, simulatedTimerOptions,
} from '../src/live/simulated-timer.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';

let tempRoot = '';
let db: TypedDb;
let settings: Settings;

before(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'derbynext-simtimer-'));
  const configDir = join(tempRoot, 'config');
  const dataDir = join(tempRoot, 'data');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  ensureRace({ configDir, dataDir });
  const env = readInstallation({ cwd: tempRoot, configDir, dataDir, timezone: 'UTC' });
  db = await raceDb(sqlitePath(env.connection)!);
  settings = await Settings.load(db);

  // One round of two heats on a three-lane track; lane 3 is empty in heat 2
  await db.run("INSERT INTO Partitions (partitionid, name, sortorder) VALUES (1, 'Lions', 1)");
  await db.run("INSERT INTO Classes (classid, class, sortorder) VALUES (1, 'Lions', 1)");
  await db.run("INSERT INTO Ranks (rankid, rank, classid, sortorder) VALUES (1, 'Lions', 1, 1)");
  await db.run('INSERT INTO Rounds (roundid, classid, round, phase, charttype) VALUES (1, 1, 1, 0, 0)');
  for (const [id, car] of [[1, 101], [2, 102], [3, 103]]) {
    await db.run('INSERT INTO RegistrationInfo (racerid, carnumber, lastname, firstname, partitionid, classid, rankid, passedinspection, exclude)'
      + " VALUES (:id, :car, 'Racer', 'R', 1, 1, 1, 1, 0)", { id, car });
  }
  const chart: [number, number, number][] = [[1, 1, 1], [1, 2, 2], [1, 3, 3], [2, 1, 2], [2, 2, 1]];
  for (const [heat, lane, racerid] of chart) {
    await db.run('INSERT INTO RaceChart (classid, roundid, heat, lane, racerid) VALUES (1, 1, :heat, :lane, :racerid)',
      { heat, lane, racerid });
  }
  await settings.set('lane_count', 3);
  await settings.set('RoundID', 1);
  await settings.set('Heat', 1);
  await settings.set('NowRacingState', 1);
});

after(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

test('race times: one per lane, ties and cars that do not finish as asked', () => {
  const o = { ...DEFAULT_SIMULATED_TIMER, dnfRate: 0, tieRate: 1 };
  const times = raceTimes([1, 2, 3], o, () => 0.5);
  assert.deepEqual([...times.keys()], [1, 2, 3]);
  const sorted = [...times.values()].map(Number).sort();
  assert.equal(sorted[0], sorted[1], 'a tie for first');

  const fields = new Map(finishedFields(new Map([[1, 3.1], [2, null], [3, 3.1], [4, 2.95]])));
  assert.equal(fields.get('lane2'), '9.999', 'did not finish');
  assert.equal(fields.has('place2'), false);
  assert.equal(fields.get('place4'), '1');
  assert.equal(fields.get('place1'), '2');
  assert.equal(fields.get('place3'), '2', 'a tie shares the place');
});

test('options: saved values are kept in range', async () => {
  await settings.set('simulated-timer-options', JSON.stringify({ start: 'remote', delay: 999, minTime: 3, maxTime: 2, dnfRate: 5 }));
  const o = simulatedTimerOptions(settings);
  assert.equal(o.start, 'remote');
  assert.equal(o.delay, 60);
  assert.ok(o.maxTime >= o.minTime);
  assert.equal(o.dnfRate, 1);
  await settings.set('simulated-timer-options', '{}');
});

test('simulated timer: connects, races the staged heats, and stops when switched off', async () => {
  let clock = 1_000_000;
  const published: string[] = [];
  const sim = new SimulatedTimer(async () => ({ db, settings, homedir: tempRoot }), (a) => published.push(a),
    { now: () => clock, random: () => 0.3 });
  const run = async (seconds: number) => {
    for (let t = 0; t < seconds * 4; ++t) {
      clock += 250;
      await sim.tick();
    }
  };

  await run(2);
  assert.equal(settings.get('timer-type'), undefined, 'does nothing while switched off');

  await settings.set('simulated-timer', 1);
  await settings.set('simulated-timer-options', JSON.stringify({ delay: 1 }));
  await run(30);

  const results = await db.all<{ heat: number; lane: number; finishtime: number | null; finishplace: number | null }>(
    'SELECT heat, lane, finishtime, finishplace FROM RaceChart WHERE roundid = 1 ORDER BY heat, lane');
  assert.equal(results.length, 5);
  for (const r of results) {
    assert.ok(r.finishtime !== null && r.finishtime > 2 && r.finishtime < 4, `heat ${r.heat} lane ${r.lane} was timed`);
    assert.ok(r.finishplace !== null);
  }
  assert.equal(settings.get('timer-type'), 'SimulatedTimer');
  assert.ok(published.includes('timer-message'), 'screens are told');

  await settings.set('simulated-timer', 0);
  await run(1);
  assert.equal(settings.get('timer_current'), '');
});
