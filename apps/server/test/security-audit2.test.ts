// Security audit #2 regression tests:
// - importRaceArchive SQL identifier injection, stripped RaceInfo keys, SVG rejection
// - readZip ZIP bomb uncompressed size & entry count limits
// - clientIp rightmost X-Forwarded-For (anti-spoofing)
// - isCrossOriginWrite CSRF guard
// - snapshot.put pre-auth check (no Events write), SVG/extension check, high-water folder preservation
// - ballot.get / vote.cast publicPhones enforcement
// - timer.log sandbox to logs-directory
// - DEVICE_JOB.display scoped to ViewRaceResults (no PresentAwards)

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEVICE_JOB } from '../src/accounts/race-access.ts';
import { SqliteDb } from '../src/db/typed-db.ts';
import { SQL_SCRIPTS } from '../src/db/sql-scripts.ts';
import { importRaceArchive } from '../src/domain/race-archive.ts';
import { clientIp } from '../src/http/rate-limit.ts';
import { LocalFiles } from '../src/media/race-files.ts';
import { createZip, readZip } from '../src/media/zip.ts';
import { restoreSnapshot, safePhotoName } from '../src/routes/snapshot-put.ts';
import { isCrossOriginWrite } from '../src/server.ts';
import { Permission } from '../src/session/permissions.ts';
import { startRaceServer } from './race-server.ts';

function makeSqliteDb(file: string): { db: SqliteDb; close: () => void } {
  const raw = new DatabaseSync(file);
  return { db: new SqliteDb(raw), close: () => raw.close() };
}

async function initSchema(db: SqliteDb): Promise<void> {
  for (const stmt of SQL_SCRIPTS.schema ?? []) {
    await db.exec(stmt);
  }
}

test('importRaceArchive rejects SQLite with injected column names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dn-sec2-sqli-'));
  try {
    const evilFile = join(dir, 'evil.sqlite');
    const src = new DatabaseSync(evilFile);
    src.exec('CREATE TABLE RaceInfo (raceinfoid INTEGER PRIMARY KEY, itemkey TEXT, itemvalue TEXT)');
    src.exec('CREATE TABLE RegistrationInfo (racerid INTEGER PRIMARY KEY, "carnumber) VALUES (1); --" TEXT)');
    src.exec('INSERT INTO RegistrationInfo VALUES (1, \'x\')');
    src.close();

    const { db: targetDb, close } = makeSqliteDb(join(dir, 'target.sqlite'));
    await initSchema(targetDb);
    const bytes = (await import('node:fs')).readFileSync(evilFile);
    await assert.rejects(
      () => importRaceArchive(targetDb, new LocalFiles(), dir, bytes, 'evil.sqlite'),
      (err: unknown) => (err as { code?: string }).code === 'bad-database',
    );
    close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importRaceArchive strips timer-log/_ws_trigger_port and skips disguised SVG photos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dn-sec2-imp-'));
  try {
    const srcFile = join(dir, 'src.sqlite');
    const src = new DatabaseSync(srcFile);
    for (const stmt of SQL_SCRIPTS.schema ?? []) src.exec(stmt);
    src.exec("INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('timer-log', '/etc/passwd')");
    src.exec("INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('_ws_trigger_port', '80:169.254.169.254')");
    src.exec("INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('lane_count', '4')");
    src.close();

    const zip = createZip([
      { name: 'race.sqlite', data: (await import('node:fs')).readFileSync(srcFile) },
      { name: 'racers/xss.jpg', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') },
      { name: 'racers/ok.jpg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) },
    ]);

    const { db: targetDb, close } = makeSqliteDb(join(dir, 'target.sqlite'));
    await initSchema(targetDb);
    const out = await importRaceArchive(targetDb, new LocalFiles(), dir, zip, 'race.zip');
    assert.equal(out.photos, 1, 'disguised SVG should be skipped');
    assert.equal(await targetDb.value("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'timer-log'"), undefined);
    assert.equal(await targetDb.value("SELECT itemvalue FROM RaceInfo WHERE itemkey = '_ws_trigger_port'"), undefined);
    assert.equal(await targetDb.value("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'lane_count'"), '4');
    close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readZip blocks ZIP bombs exceeding maxEntryBytes or maxTotalBytes', () => {
  const big = Buffer.alloc(1024 * 64, 0x41); // highly compressible
  const zip = createZip([{ name: 'bomb.txt', data: big }]);
  assert.throws(
    () => readZip(zip, { maxEntryBytes: 1024 }),
    /exceeds maximum uncompressed size/,
  );
  assert.throws(
    () => readZip(zip, { maxTotalBytes: 2048 }),
    /exceeds maximum uncompressed size/,
  );
  assert.throws(
    () => readZip(zip, { maxEntries: 0 }),
    /too many entries/,
  );
});

test('clientIp uses rightmost X-Forwarded-For entry to prevent spoofing', () => {
  const prev = process.env.DERBYNEXT_TRUST_PROXY;
  process.env.DERBYNEXT_TRUST_PROXY = '1';
  try {
    const req = {
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8, 198.51.100.99' },
      socket: { remoteAddress: '10.0.0.1' },
    } as unknown as IncomingMessage;
    assert.equal(clientIp(req), '198.51.100.99');
  } finally {
    if (prev === undefined) delete process.env.DERBYNEXT_TRUST_PROXY;
    else process.env.DERBYNEXT_TRUST_PROXY = prev;
  }
});

test('isCrossOriginWrite blocks cross-site cookie-authenticated POSTs and allows same-origin', () => {
  const mk = (method: string, headers: Record<string, string>) => ({ method, headers }) as unknown as IncomingMessage;
  assert.equal(isCrossOriginWrite(mk('POST', { host: 'derbynext.org', cookie: 'a=1', origin: 'https://evil.example' })), true);
  assert.equal(isCrossOriginWrite(mk('POST', { host: 'derbynext.org', cookie: 'a=1', origin: 'null' })), true);
  assert.equal(isCrossOriginWrite(mk('POST', { host: 'derbynext.org', cookie: 'a=1', 'sec-fetch-site': 'cross-site' })), true);
  assert.equal(isCrossOriginWrite(mk('POST', { host: 'derbynext.org', cookie: 'a=1', origin: 'https://derbynext.org', 'sec-fetch-site': 'same-origin' })), false);
  assert.equal(isCrossOriginWrite(mk('GET', { host: 'derbynext.org', cookie: 'a=1', origin: 'https://evil.example' })), false);
  assert.equal(isCrossOriginWrite(mk('POST', { host: 'derbynext.org', origin: 'https://evil.example' })), false);
});

test('safePhotoName requires image extension and restoreSnapshot strips timer-log', async () => {
  assert.equal(safePhotoName('car.jpg'), true);
  assert.equal(safePhotoName('evil.svg'), false);
  assert.equal(safePhotoName('evil.html'), false);
  assert.equal(safePhotoName('noext'), false);

  const dir = mkdtempSync(join(tmpdir(), 'dn-sec2-snap-'));
  try {
    const { db, close } = makeSqliteDb(join(dir, 'r.sqlite'));
    await initSchema(db);
    await db.run("INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('photo-directory', :d)", { d: join(dir, 'racers') });
    const snap = JSON.stringify([
      {
        table: 'RaceInfo',
        'high-water': 1,
        missing: [],
        rows: [
          { raceinfoid: 1, itemkey: 'timer-log', itemvalue: '/etc/shadow' },
        ],
      },
    ]);
    const res = await restoreSnapshot(db, dir, snap);
    assert.equal(res.ok, true);
    assert.equal(await db.value("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'timer-log'"), undefined);
    assert.equal(await db.value("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'photo-directory'"), join(dir, 'racers'));
    close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DEVICE_JOB.display does not grant PresentAwards or ViewAwards', () => {
  assert.equal(DEVICE_JOB.display.permissions & Permission.PresentAwards, 0);
  assert.equal(DEVICE_JOB.display.permissions & Permission.ViewAwards, 0);
  assert.equal(DEVICE_JOB.display.permissions & Permission.ControlRace, 0);
  assert.notEqual(DEVICE_JOB.display.permissions & Permission.ViewRaceResults, 0);
});

test('HTTP security: ballot.get blocked when publicPhones off, timer.log sandboxed, snapshot.put pre-auth clean', async () => {
  const srv = await startRaceServer('dn-sec2-http-');
  try {
    // 1. ballot.get refused when publicPhones is off
    const ballot = await fetch(new URL('api/queries/ballot.get', srv.baseUrl));
    assert.notEqual(ballot.status, 200);
    const ballotJson = await ballot.json() as { ok: boolean; code?: string };
    assert.equal(ballotJson.ok, false);
    assert.equal(ballotJson.code, 'no-phones');

    // 2. unauthenticated snapshot.put rejected without writing to Events
    const countEvents = async () => Number(await (await import('../src/db/race-db.ts')).raceDb(srv.database).then((d) => d.value<number>('SELECT COUNT(*) FROM Events')) ?? 0);
    const beforeEvents = await countEvents();
    const form = new FormData();
    form.set('action', 'snapshot.put');
    form.set('snapshot', new Blob(['[]'], { type: 'application/json' }), 's.json');
    const snapRes = await fetch(new URL('api/actions/snapshot.put', srv.baseUrl), { method: 'POST', body: form });
    assert.equal(snapRes.status, 403);
    const afterEvents = await countEvents();
    assert.equal(afterEvents, beforeEvents, 'unauthenticated snapshot.put must not write to Events');

    // 3. timer.log refuses to read files outside logs-directory
    const secretFile = join(srv.workDir, 'secret-outside.txt');
    writeFileSync(secretFile, 'TOP_SECRET_DATA');
    await srv.exec(`INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('logs-directory', '${join(srv.workDir, 'logs')}')`);
    await srv.exec(`INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('timer-log', '${secretFile}')`);
    const cookie = await srv.coordinator();
    const logRes = await fetch(new URL('api/queries/timer.log', srv.baseUrl), { headers: { cookie } });
    const logBody = await logRes.text();
    assert.ok(!logBody.includes('TOP_SECRET_DATA'), 'timer.log must not read outside logs-directory');

    // 4. Cross-origin cookie-authenticated POST is blocked by CSRF guard
    const csrfRes = await fetch(new URL('api/actions/racer.fake', srv.baseUrl), {
      method: 'POST',
      headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'ngroups=1&racers_per_group=1',
    });
    assert.equal(csrfRes.status, 403);
  } finally {
    await srv.close();
  }
});

test('ChangeFeed changesOnly mode sends change events without leaking state snapshots', async () => {
  const { EventEmitter } = await import('node:events');
  const { ChangeFeed } = await import('../src/live/change-feed.ts');
  const feed = new ChangeFeed();
  feed.setStateProvider(() => ({ secretRacer: 'Alice Private' }));

  const chunks: string[] = [];
  const req = new EventEmitter() as unknown as IncomingMessage;
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(chunk: string) { chunks.push(chunk); return true; },
    end() {},
  }) as unknown as import('node:http').ServerResponse;

  feed.subscribe(req, res, { changesOnly: true });
  feed.publish('racer.pass');
  await new Promise((r) => setTimeout(r, 20));
  feed.close();

  const out = chunks.join('');
  assert.ok(out.includes('event: change'), 'should receive change event');
  assert.ok(!out.includes('event: state'), 'changesOnly client must not receive state snapshot');
  assert.ok(!out.includes('Alice Private'), 'changesOnly client must not see other racers');
});
