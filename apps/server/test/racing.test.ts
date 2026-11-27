import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Settings } from '../src/db/settings.ts';
import { schemaDb } from './test-db.ts';
import { TypedDb } from '../src/db/typed-db.ts';
import { TIMER_TEST_ROUNDID } from '../src/db/types.ts';
import { createClass } from '../src/domain/groups.ts';
import {
  captureLastHeatResults,
  clearLastHeat,
  getLastHeat,
  isAllZeroes,
  parseHeatResults,
  writeHeatResults,
} from '../src/domain/heat-results.ts';
import { findOrCreatePartition, insertNewRacer } from '../src/domain/racers.ts';
import {
  advanceHeat,
  getNextHeat,
  getRacingState,
  getRunningRound,
  setCurrentHeat,
  setRacingState,
  type RacingContext,
} from '../src/domain/racing.ts';
import { assignMasterHeats, scheduleOneRound } from '../src/domain/schedule.ts';

async function openTestDb(): Promise<{ db: TypedDb; settings: Settings }> {
  return await schemaDb();
}

function makeContext(db: TypedDb, settings: Settings): {
  ctx: RacingContext;
  starts: number;
  cancels: number;
  echoed: string[];
  failures: { code: string; description: string }[];
} {
  const state = {
    starts: 0,
    cancels: 0,
    echoed: [] as string[],
    failures: [] as { code: string; description: string }[],
  };
  const ctx: RacingContext = {
    db,
    settings,
    replay: {
      async start() {
        state.starts++;
      },
      async cancel() {
        state.cancels++;
      },
    },
    json: {
      set() {},
      failure(code, description) {
        state.failures.push({ code, description });
      },
    },
  };
  return { ctx, ...state, get starts() { return state.starts; }, get cancels() { return state.cancels; } };
}

async function seedScheduledRound(db: TypedDb, settings: Settings, className = 'Lions', count = 4, nlanes = 4): Promise<{
  classid: number;
  roundid: number;
}> {
  await settings.set('lane_count', nlanes);
  const classid = await createClass(db, className, true);
  const roundid = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :classid AND round = 1', { classid }))!;
  const partitionid = await findOrCreatePartition(db, 'Default');
  const rankid = (await db.value<number>('SELECT rankid FROM Partitions WHERE partitionid = :partitionid', { partitionid }))!;
  for (let i = 1; i <= count; ++i) {
    const racerid = await insertNewRacer(
      db,
      { firstname: 'Racer', lastname: `${i}`, carnumber: 100 + i, classid, rankid, partitionid },
      () => {},
    );
    await db.run('UPDATE RegistrationInfo SET passedinspection = 1 WHERE racerid = :racerid', { racerid });
  }
  const ok = await scheduleOneRound(db, settings, roundid, nlanes, 1, { set() {}, failure() {} });
  assert.equal(ok, true);
  return { classid, roundid };
}

test('getRacingState preserves PHP empty-string != 0 parity', async () => {
  const { settings } = await openTestDb();
  assert.equal(getRacingState(settings), false);
  await settings.set('NowRacingState', '0');
  assert.equal(getRacingState(settings), false);
  await settings.set('NowRacingState', '1');
  assert.equal(getRacingState(settings), true);
  await settings.set('NowRacingState', '');
  assert.equal(getRacingState(settings), true);
});

test('setRacingState validates heat readiness and manages replay lifecycle', async () => {
  const { db, settings } = await openTestDb();
  const { ctx } = makeContext(db, settings);
  const { roundid } = await seedScheduledRound(db, settings);

  // No current heat yet
  assert.equal(await setRacingState(ctx, 1), false);
  assert.equal(getRacingState(settings), false);

  // Valid unrun heat
  await setCurrentHeat(db, settings, roundid, 1);
  assert.equal(await setRacingState(ctx, 1), true);
  assert.equal(getRacingState(settings), true);

  // Turning off succeeds
  assert.equal(await setRacingState(ctx, 0), true);
  assert.equal(getRacingState(settings), false);

  // Heat with existing results cannot start racing
  await db.run('UPDATE RaceChart SET finishtime = 3.1 WHERE roundid = :roundid AND heat = 1 AND lane = 1', { roundid });
  assert.equal(await setRacingState(ctx, 1), false);

  // Timer test round is always allowed
  await setCurrentHeat(db, settings, TIMER_TEST_ROUNDID, 1);
  assert.equal(await setRacingState(ctx, 1), true);
});

test('getNextHeat handles round schedule and master schedule', async () => {
  const { db, settings } = await openTestDb();
  const r1 = await seedScheduledRound(db, settings, 'Lions', 4, 4);
  const r2 = await seedScheduledRound(db, settings, 'Tigers', 4, 4);
  await assignMasterHeats(db);

  // Round schedule
  const roundCurrent = { use_master_sched: 0, use_points: 0, now_racing: 0, class: 'Lions', roundid: r1.roundid, heat: 2 };
  assert.deepEqual(await getNextHeat(db, roundCurrent, 'first'), { roundid: r1.roundid, heat: 1 });
  assert.deepEqual(await getNextHeat(db, roundCurrent, 'next'), { roundid: r1.roundid, heat: 3 });
  assert.deepEqual(await getNextHeat(db, roundCurrent, 'next-up'), { roundid: r1.roundid, heat: 3 });
  assert.deepEqual(await getNextHeat(db, roundCurrent, 'prev'), { roundid: r1.roundid, heat: 1 });
  assert.deepEqual(await getNextHeat(db, roundCurrent, 4), { roundid: r1.roundid, heat: 4 });

  // Master schedule
  const masterCurrent = { use_master_sched: 1, use_points: 0, now_racing: 0, class: '', roundid: undefined, heat: undefined };
  const firstMaster = await getNextHeat(db, masterCurrent, 'next-up');
  assert.ok(firstMaster !== false);
  const nextMaster = await getNextHeat(db, { ...masterCurrent, roundid: firstMaster.roundid, heat: firstMaster.heat }, 'next');
  assert.ok(nextMaster !== false);
  assert.notDeepEqual(nextMaster, firstMaster);
  const prevMaster = await getNextHeat(db, { ...masterCurrent, roundid: nextMaster.roundid, heat: nextMaster.heat }, 'prev');
  assert.deepEqual(prevMaster, firstMaster);

  // Numeric request bypasses master schedule
  assert.deepEqual(await getNextHeat(db, { ...masterCurrent, roundid: r2.roundid, heat: 1 }, '3'), { roundid: r2.roundid, heat: '3' });
});

test('advanceHeat triggers playlistAfterRound on completed round (PHP true == "next" parity)', async () => {
  const { db, settings } = await openTestDb();
  const { ctx } = makeContext(db, settings);
  const r1 = await seedScheduledRound(db, settings, 'Lions', 4, 4);
  const r2 = await seedScheduledRound(db, settings, 'Tigers', 4, 4);

  // Mark all heats in r1 as completed
  await db.run("UPDATE RaceChart SET finishtime = 3.0, finishplace = 1, completed = '2026-01-01 00:00:00' WHERE roundid = :roundid", {
    roundid: r1.roundid,
  });

  // Add r1 (seq 1) and r2 (seq 2) to Playlist so performPlaylistAfterRound finds the entry after r1
  await db.run('INSERT INTO Playlist(seq, classid, round, n_times_per_lane) VALUES(1, :classid, 1, 1)', {
    classid: r1.classid,
  });
  await db.run('INSERT INTO Playlist(seq, classid, round, n_times_per_lane) VALUES(2, :classid, 1, 1)', {
    classid: r2.classid,
  });

  await setCurrentHeat(db, settings, r1.roundid, 1);
  await settings.set('ClassID', r1.classid);
  const current = await getRunningRound(db, settings);
  current.now_racing = 1;

  // Even though requested is 'first' (not 'next'), PHP's `$requested = true; if ($requested == 'next')`
  // fires playlistAfterRound when the target heat is already finished and the round is completed.
  const ok = await advanceHeat(ctx, current, 'first', false);
  assert.equal(ok, true);
  assert.equal(Number(settings.get('RoundID')), r2.roundid);
  assert.equal(Number(settings.get('ClassID')), r2.classid);
});

test('parseHeatResults and writeHeatResults preserve "" / "0" empty checks, wildcard "0", and tie places', async () => {
  const { db, settings } = await openTestDb();
  const { roundid } = await seedScheduledRound(db, settings, 'Lions', 4, 4);
  await setCurrentHeat(db, settings, roundid, 1);

  const postWithEmptyAndZero = new Map([
    ['roundid', '0'],
    ['heat', '0'],
    ['lane1', '3.100'],
    ['lane2', ''],
    ['lane3', '0'],
    ['lane4', '3.200'],
  ]);
  const parsedPartial = parseHeatResults(postWithEmptyAndZero, 4);
  assert.equal(parsedPartial[1].time, '');
  assert.equal(parsedPartial[2].time, '0');
  assert.equal(isAllZeroes([{ time: '0.000' }, { time: '0' }]), true);
  assert.equal(isAllZeroes(parsedPartial), false);

  const echoed: string[] = [];
  // Wildcard roundid='0' & heat='0' is accepted; lane2='' and lane3='0' are treated as empty (not written, no places computed)
  const okPartial = await writeHeatResults(db, settings, postWithEmptyAndZero, parsedPartial, (code) => echoed.push(code));
  assert.equal(okPartial, true);
  assert.equal(echoed.length, 0);

  const rowsAfterPartial = await db.all<{ lane: number; finishtime: number | null; finishplace: number | null }>(
    'SELECT lane, finishtime, finishplace FROM RaceChart WHERE roundid = :roundid AND heat = 1 ORDER BY lane',
    { roundid },
  );
  assert.equal(rowsAfterPartial[0].finishtime, 3.1);
  assert.equal(rowsAfterPartial[1].finishtime, null);
  assert.equal(rowsAfterPartial[2].finishtime, null);
  assert.equal(rowsAfterPartial[3].finishtime, 3.2);
  assert.equal(rowsAfterPartial[0].finishplace, null);

  // Full results with tie on lanes 2 & 3
  const postTie = new Map([
    ['lane1', '3.500'],
    ['lane2', '3.100'],
    ['lane3', '3.100'],
    ['lane4', '3.900'],
  ]);
  const okTie = await writeHeatResults(db, settings, postTie, parseHeatResults(postTie, 4), (code) => echoed.push(code));
  assert.equal(okTie, true);

  const rowsAfterTie = await db.all<{ lane: number; finishplace: number | null }>(
    'SELECT lane, finishplace FROM RaceChart WHERE roundid = :roundid AND heat = 1 ORDER BY lane',
    { roundid },
  );
  assert.deepEqual(
    rowsAfterTie.map((r) => r.finishplace),
    [3, 1, 1, 4],
  );
});

test('writeHeatResults rejects empty string roundid when current roundid is non-empty', async () => {
  const { db, settings } = await openTestDb();
  const { roundid } = await seedScheduledRound(db, settings, 'Lions', 4, 4);
  await setCurrentHeat(db, settings, roundid, 1);

  const echoed: string[] = [];
  const ok = await writeHeatResults(
    db,
    settings,
    new Map([['roundid', ''], ['heat', '1'], ['lane1', '3.1']]),
    parseHeatResults(new Map([['lane1', '3.1']]), 4),
    (code) => echoed.push(code),
  );
  assert.equal(ok, false);
  assert.match(echoed[0] ?? '', /wrong-heat/);
});

test('captureLastHeatResults, getLastHeat, and clearLastHeat round-trip sparse lanes', async () => {
  const { db, settings } = await openTestDb();
  const { roundid } = await seedScheduledRound(db, settings, 'Lions', 3, 4);
  await db.run('UPDATE RaceChart SET finishtime = 3.111 WHERE roundid = :roundid AND heat = 1 AND lane = 1', { roundid });
  // Leave lane 2 without result or delete it to test sparse lane padding
  await db.run('DELETE FROM RaceChart WHERE roundid = :roundid AND heat = 1 AND lane = 2', { roundid });
  await db.run('UPDATE RaceChart SET finishtime = 3.333 WHERE roundid = :roundid AND heat = 1 AND lane = 3', { roundid });

  await captureLastHeatResults(db, settings, roundid, 1);
  const last = getLastHeat(settings);
  assert.equal(last[0], String(roundid));
  assert.equal(last[1], '1');
  assert.equal(last[2], '3.111');
  assert.equal(last[3], '');
  assert.equal(last[4], '3.333');

  await clearLastHeat(db);
  assert.deepEqual(getLastHeat(await Settings.load(db)), ['']);
});
