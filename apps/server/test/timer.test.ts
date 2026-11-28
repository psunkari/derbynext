import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppContext } from '../src/app-context.ts';
import { openDatabase } from '../src/db.ts';
import { raceDb } from '../src/db/race-db.ts';
import { Settings } from '../src/db/settings.ts';
import { EXPECTED_SCHEMA_VERSION, SQL_SCRIPTS } from '../src/db/sql-scripts.ts';
import { schemaDb } from './test-db.ts';
import { SqliteDb, TypedDb } from '../src/db/typed-db.ts';
import { TIMER_TEST_ROUNDID } from '../src/db/types.ts';
import { createClass } from '../src/domain/groups.ts';
import { findOrCreatePartition, insertNewRacer } from '../src/domain/racers.ts';
import { setCurrentHeat } from '../src/domain/racing.ts';
import {
  decodeTimerFlags,
  hasRemoteStart,
  sendTimerAssignments,
  TimerState,
  TIMER_CONNECTED,
  TIMER_NOT_CONNECTED,
  TIMER_RUNNING,
  TIMER_STAGING,
  TIMER_UNCONFIRMED,
  TIMER_UNHEALTHY,
  timerTestEnd,
  timerTestRecordedResults,
  timerTestStart,
  timerTestUpdateLaneMask,
} from '../src/domain/timer.ts';
import { jsonPretty, JsonFloat } from '../src/http/wire-json.ts';
import { timerMessageHandler } from '../src/routes/timer-message.ts';
import { SessionStore } from '../src/session/store.ts';

async function openMemoryDb(): Promise<{ db: TypedDb; settings: Settings }> {
  const { db, settings } = await schemaDb();
  await settings.set('schema', EXPECTED_SCHEMA_VERSION);
  return { db, settings };
}

test('TimerState handles timeout, negative lastContact pinning, and malfunction expiration', async () => {
  const { db, settings } = await openMemoryDb();
  let clock = 1000;
  const now = () => clock;

  const initial = await TimerState.load(db, settings, now);
  assert.equal(initial.state(), TIMER_NOT_CONNECTED);
  assert.equal(initial.lastContact(), 0);

  initial.toState(TIMER_CONNECTED);
  initial.setMalfunction(30, 'Gate+stuck');
  await initial.write(true);
  assert.equal(settings.get('timer_state'), '2+1000+1030+Gate+stuck');

  // At t=1020: not timed out, malfunction still active (plus '+' preserved in message).
  clock = 1020;
  const active = await TimerState.load(db, settings, now);
  assert.equal(active.is(TIMER_CONNECTED), true);
  assert.equal(active.troubled(), true);
  assert.equal(active.malfunction(), 'Gate+stuck');
  assert.equal(active.secondsSinceLastContact(), 20);

  // At t=1030: malfunction expired, connection still alive.
  clock = 1030;
  const cleared = await TimerState.load(db, settings, now);
  assert.equal(cleared.is(TIMER_CONNECTED), true);
  assert.equal(cleared.troubled(), false);
  assert.equal(cleared.malfunction(), '');

  // At t=1061: >60s since lastContact (1000), times out to TIMER_NOT_CONNECTED and logs action.
  clock = 1061;
  const overdue = await TimerState.load(db, settings, now);
  assert.equal(overdue.is(TIMER_NOT_CONNECTED), true);
  const logged = await db.one<{ request: string }>('SELECT request FROM ActionHistory ORDER BY historyid DESC LIMIT 1');
  assert.ok(logged?.request.includes('timer.*overdue'));

  // Negative lastContact pins state and never renews or times out.
  await settings.set('timer_state', `${TIMER_CONNECTED}+-1++`);
  clock = 999999;
  const pinned = await TimerState.load(db, settings, now);
  assert.equal(pinned.is(TIMER_CONNECTED), true);
  assert.equal(pinned.secondsSinceLastContact(), 0);
  await pinned.write(true);
  assert.equal(settings.get('timer_state'), '2+-1++');
});

test('decodeTimerFlags and sendTimerAssignments pass values as they are and clear pending', async () => {
  const { db } = await openMemoryDb();
  const post = new Map<string, string>([
    ['flag-fast', 'bool:true'],
    ['desc-fast', 'Fast mode'],
    ['ports', 'COM1,COM2'],
    ['device-dev1', 'Microwizard'],
  ]);
  await decodeTimerFlags(db, post);

  const flags = await db.all<{ kind: string; key: string; type: string | null; value: string | null; description: string | null }>(
    'SELECT kind, key, type, value, description FROM TimerSettings ORDER BY kind, key',
  );
  assert.equal(flags.length, 3);
  assert.deepEqual({ ...flags.find((r) => r.kind === 'flag') }, {
    kind: 'flag',
    key: 'fast',
    type: 'bool',
    value: 'true',
    description: 'Fast mode',
  });

  // Queue pending assignments (with characters XML would have escaped).
  await db.run("UPDATE TimerSettings SET pending = :val WHERE kind = 'flag' AND key = 'fast'", {
    val: 'A&B"<>\'',
  });
  await db.run("UPDATE TimerSettings SET pending = :val WHERE kind = 'ports'", {
    val: '/dev/tty<0>',
  });
  await db.run("INSERT INTO TimerSettings(kind, pending) VALUES('pending-device', :val)", {
    val: 'Smart"Line',
  });

  assert.deepEqual(await sendTimerAssignments(db), {
    'assign-flags': [{ flag: 'fast', value: 'A&B"<>\'' }],
    'assign-port': '/dev/tty<0>',
    'assign-device': 'Smart"Line',
    query: true,
  });

  const remainingPending = await db.value<number>('SELECT COUNT(*) FROM TimerSettings WHERE pending IS NOT NULL');
  assert.equal(remainingPending, 0);
  const remainingPendingDevices = await db.value<number>("SELECT COUNT(*) FROM TimerSettings WHERE kind = 'pending-device'");
  assert.equal(remainingPendingDevices, 0);
});

test('openDatabase runs startup migration for drop-slowest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'derbynext-timer-mig-'));
  try {
    const dbPath = join(dir, 'test.sqlite');
    const raw = new DatabaseSync(dbPath);
    for (const stmt of SQL_SCRIPTS.schema) raw.exec(stmt);
    const settings = await Settings.load(new SqliteDb(raw));
    await settings.set('schema', EXPECTED_SCHEMA_VERSION);
    await settings.set('drop-slowest', 1);
    raw.close();

    const opened = await openDatabase(dbPath);
    const migrated = await Settings.load(new SqliteDb(opened));
    assert.equal(migrated.get('scoring'), '1');
    opened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('timer-message state transitions: HELLO competing, IDENTIFIED, STARTED, FINISHED reverse-lanes & all-zeroes, HEARTBEAT #218, MALFUNCTION, abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'derbynext-timer-msg-'));
  try {
    const dbPath = join(dir, 'race.sqlite');
    const raw = new DatabaseSync(dbPath);
    for (const stmt of SQL_SCRIPTS.schema) raw.exec(stmt);
    const db = new SqliteDb(raw);
    const settings = await Settings.load(new SqliteDb(raw));
    await settings.set('schema', EXPECTED_SCHEMA_VERSION);
    await settings.set('lane_count', 4);
    await settings.set('reverse-lanes', 1);

    // Create a class, 4 racers, round 1, and schedule 1 heat.
    const classid = await createClass(db, 'Lions', true);
    const rankid = await findOrCreatePartition(db, 'Lions');
    const roundid = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :classid', { classid }))!;
    for (let i = 1; i <= 4; i++) {
      const racerid = await insertNewRacer(db, {
        firstname: `Racer${i}`,
        lastname: 'Test',
        carnumber: 100 + i,
        carname: '',
        rankid,
        classid,
        exclude: false,
      }, () => {});
      await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid) VALUES(:roundid, 1, :lane, :racerid)', {
        roundid,
        lane: i,
        racerid,
      });
      await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid) VALUES(:roundid, 2, :lane, :racerid)', {
        roundid,
        lane: i,
        racerid,
      });
    }
    await setCurrentHeat(db, settings, roundid, 1);
    await settings.set('ClassID', classid);
    await settings.set('NowRacingState', 1);
    raw.close();

    const app = new AppContext(new SessionStore(join(dir, 'sessions.sqlite')), () => ({
      configured: true,
      connection: `sqlite:${dbPath}`,
      homedir: dir,
      configdir: dir,
      configdir_raw: dir,
      cwd: dir,
      timezone: 'UTC',
      default_database_directory: dir,
      post_setup_role: 'RaceCoordinator',
      roles: [{ name: '', permissions: 4096, interactive: false, passwordHash: '' }],
    }));

    const handler = timerMessageHandler(app);
    const send = async (params: Record<string, string>, userAgent = 'DerbyTimer/1') => {
      const req = {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': userAgent,
        },
      } as unknown as IncomingMessage;
      const body = Buffer.from(new URLSearchParams({ action: 'timer-message', ...params }).toString());
      const res = await handler({ call: { kind: 'action', name: 'timer-message' }, req, body });
      assert.ok(res !== null && !('file' in res));
      return (res.ok ? { ok: true, ...res.values } : { ok: false, code: res.code, ...res.values }) as Record<string, unknown>;
    };

    // 1. HELLO from Agent1 -> SEARCHING, then competing HELLO from Agent2 -> competing: Agent1
    const hello1 = await send({ message: 'HELLO', interface: 'serial', build: '42' }, 'Agent<1>');
    assert.equal(hello1.ok, true);
    assert.equal(hello1.query, true);
    const hello2 = await send({ message: 'HELLO' }, 'Agent2');
    assert.equal(hello2.competing, 'Agent<1>');

    // 2. IDENTIFIED -> CONNECTED and stages heat 1 with heat-ready
    const identified = await send({
      message: 'IDENTIFIED',
      lane_count: '4',
      timer: 'FastTrack',
      human: 'FastTrack K3',
      ident: 'FT-1',
      options: 'opt',
      confirmed: '1',
    }, 'Agent<1>');
    assert.equal((identified['heat-ready'] as { heat: number }).heat, 1);

    // 3. HEARTBEAT #218: confirmed=1 must NOT flip TIMER_STAGING back to TIMER_CONNECTED
    await send({ message: 'HEARTBEAT', confirmed: '1' }, 'Agent<1>');
    // As the server opens it (a Postgres copy with DERBYNEXT_POSTGRES)
    const tdb = await raceDb(dbPath);
    const tsettings = await Settings.load(tdb);
    assert.equal((await TimerState.load(tdb)).is(TIMER_STAGING), true);

    // 4. STARTED -> TIMER_RUNNING; HEARTBEAT confirmed=1 still keeps TIMER_RUNNING (#218)
    await send({ message: 'STARTED' }, 'Agent<1>');
    assert.equal((await TimerState.load(tdb)).is(TIMER_RUNNING), true);
    await send({ message: 'HEARTBEAT', confirmed: '1' }, 'Agent<1>');
    assert.equal((await TimerState.load(tdb)).is(TIMER_RUNNING), true);

    // 5. FINISHED with reverse-lanes=1: lane1 time goes to physical lane 4, lane4 time goes to physical lane 1
    const finished = await send({
      message: 'FINISHED',
      lane1: '3.100',
      lane2: '3.200',
      lane3: '3.300',
      lane4: '3.400',
    }, 'Agent<1>');
    assert.equal(finished.ok, true);
    const laneRows = await tdb.all<{ lane: number; finishtime: number }>(
      'SELECT lane, finishtime FROM RaceChart WHERE roundid = :roundid AND heat = 1 ORDER BY lane',
      { roundid },
    );
    assert.deepEqual(
      laneRows.map((r) => [r.lane, r.finishtime]),
      [[1, 3.4], [2, 3.3], [3, 3.2], [4, 3.1]],
    );

    // 6. FINISHED with all-zeroes on heat 2 stops racing without writing results
    const finZero = await send({
      message: 'FINISHED',
      lane1: '0.000',
      lane2: '0.000',
      lane3: '0.000',
      lane4: '0.000',
    }, 'Agent<1>');
    assert.equal(finZero.ok, true);
    assert.equal((await Settings.load(tdb)).boolean('NowRacingState'), false);

    // 7. MALFUNCTION detectable=0 sets temporary malfunction; detectable=1 sets TIMER_UNHEALTHY
    await send({ message: 'MALFUNCTION', detectable: '0', error: 'Sensor glitch' }, 'Agent<1>');
    const tsMal = await TimerState.load(tdb);
    assert.equal(tsMal.troubled(), true);
    assert.equal(tsMal.malfunction(), 'Sensor glitch');

    await send({ message: 'MALFUNCTION', detectable: '1', error: 'Port lost' }, 'Agent<1>');
    const tsUnh = await TimerState.load(tdb);
    assert.equal(tsUnh.is(TIMER_UNHEALTHY), true);
    assert.equal(tsUnh.malfunction(), 'Port lost');

    // 8. HEARTBEAT without unhealthy/confirmed recovers TIMER_UNHEALTHY -> TIMER_CONNECTED
    await send({ message: 'HEARTBEAT' }, 'Agent<1>');
    assert.equal((await TimerState.load(tdb)).is(TIMER_CONNECTED), true);

    // 9. Abort when !racingState while STAGING
    await tsettings.set('timer_state', `${TIMER_STAGING}+${Math.floor(Date.now() / 1000)}++`);
    const aborted = await send({ message: 'HEARTBEAT' }, 'Agent<1>');
    assert.equal(aborted.abort, true);
    assert.equal((await TimerState.load(tdb)).is(TIMER_CONNECTED), true);

    // 10. confirmed=0 sets TIMER_UNCONFIRMED
    await send({ message: 'IDENTIFIED', confirmed: '0' }, 'Agent<1>');
    assert.equal((await TimerState.load(tdb)).is(TIMER_UNCONFIRMED), true);

    // 11. DISCONNECTED immediately moves STAGING -> TIMER_NOT_CONNECTED and clears timer_current/remote-start
    await tsettings.set('timer_state', `${TIMER_STAGING}+${Math.floor(Date.now() / 1000)}++`);
    await tsettings.set('timer_current', '1#1');
    await tsettings.set('remote-start', Math.floor(Date.now() / 1000));
    const disc = await send({ message: 'DISCONNECTED', 'remote-start': 'YES' }, 'Agent<1>');
    assert.equal(disc.ok, true);
    assert.equal((await TimerState.load(tdb)).is(TIMER_NOT_CONNECTED), true);
    assert.equal((await Settings.load(tdb)).get('timer_current'), '');
    assert.equal(hasRemoteStart(await Settings.load(tdb)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('timerTestRecordedResults sorts lanes, wraps JsonFloat, and computes tie places', async () => {
  const { db, settings } = await openMemoryDb();
  await settings.set('RoundID', 5);
  await settings.set('Heat', 2);

  await timerTestStart(db, settings);
  assert.equal(settings.integer('RoundID', 0), TIMER_TEST_ROUNDID);
  assert.equal(settings.integer('Heat', 0), 3);
  assert.equal(settings.integer('NowRacingState', 0), 1);

  await timerTestUpdateLaneMask(db, 12, settings);
  assert.equal(settings.get('tt-mask'), '12');
  assert.equal(settings.integer('RoundID', 0), TIMER_TEST_ROUNDID);

  await settings.set('tt-results-heat', 3);
  await settings.set('tt-lane10', '3.000');
  await settings.set('tt-lane2', '2.500');
  await settings.set('tt-lane1', '2.500');
  await settings.set('tt-place1', '1');

  const recorded = await timerTestRecordedResults(db);
  assert.equal(recorded.heat, '3');
  assert.equal(recorded.mask, '12');
  assert.equal(recorded.results.length, 3);
  assert.deepEqual(
    recorded.results.map((r) => [r.lane, r.time instanceof JsonFloat ? r.time.value : null, r.place]),
    [
      ['1', 2.5, '1'],
      ['2', 2.5, 1],
      ['10', 3, 3],
    ],
  );
  // JsonFloat preserves 3.0 wire format in jsonPretty
  assert.ok(jsonPretty(recorded).includes('"time": 3'));

  assert.equal(await timerTestEnd(db, settings), true);
  assert.equal(settings.integer('RoundID', 0), 5);
  assert.equal(settings.integer('Heat', 0), 2);
  assert.equal(settings.integer('NowRacingState', 0), 0);
});
