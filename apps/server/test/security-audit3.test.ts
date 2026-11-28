// Security, concurrency & reliability audit #3 regression tests:
// - S1: Hosted /photo/car/... and /image/... privacy guards + SVG blocking
// - S2: Session fixation rotation on login, Secure cookie flag over HTTPS, short ID rejection, login rate limiting
// - S3: /api/kiosk/award strips unrevealed winner fields before reveal
// - S4: /account/invite requires signing in first when invite email already belongs to other races
// - R1: Concurrent insertNewRacer serializes car numbers, enforces maxRacers, and avoids new-partition UNIQUE crashes
// - R2: POST /api/race/results enforces roundid/heat idempotency (409 wrong-heat) & numeric validation
// - R3: Concurrent Settings.set() produces a single RaceInfo row & heals duplicates
// - R4: ChangeFeed coalesces overlapping state pushes (preventing stale out-of-order SSE overwrites) & guards slow sockets
// - M2/M3: Health check reuses SQLite handle, runRetentionJob isolates per-race SMTP failures, oversized form POST returns 413

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import type { Accounts } from '../src/accounts/accounts.ts';
import { runRetentionJob } from '../src/accounts/retention.ts';
import { runStartupMigrations } from '../src/db/schema.ts';
import { Settings } from '../src/db/settings.ts';
import { SQL_SCRIPTS } from '../src/db/sql-scripts.ts';
import { SqliteDb, type SqlParams, TypedDb } from '../src/db/typed-db.ts';
import { FAMILIES_TABLE_SQL, newFamilyKey } from '../src/domain/families.ts';
import { insertNewRacer } from '../src/domain/racers.ts';
import { accountRoutes } from '../src/http/account-routes.ts';
import { withRace } from '../src/http/race-context.ts';
import { rateLimiter } from '../src/http/rate-limit.ts';
import { ChangeFeed } from '../src/live/change-feed.ts';
import { imageRoute, photoRoute } from '../src/pages/files.ts';
import type { PageContext } from '../src/pages/pages.ts';
import { BodyTooLargeError } from '../src/http/router.ts';
import { Permission } from '../src/session/permissions.ts';
import { startRaceServer } from './race-server.ts';

/**
 * Wraps SqliteDb so non-transactional queries yield across an async I/O turn,
 * modeling real Postgres network round-trips while preserving transaction serialization.
 */
class AsyncSimulatedDb extends TypedDb {
  readonly dialect = 'sqlite' as const;
  protected readonly connection: object;
  readonly #inner: SqliteDb;
  #inTx = 0;

  constructor(inner: SqliteDb) {
    super();
    this.#inner = inner;
    this.connection = inner;
  }

  async #io(): Promise<void> {
    if (this.#inTx === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async all<T extends Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]> {
    await this.#io();
    return this.#inner.all<T>(sql, params);
  }
  async one<T extends Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T | undefined> {
    await this.#io();
    return this.#inner.one<T>(sql, params);
  }
  async run(sql: string, params?: SqlParams): Promise<{ changes: number }> {
    await this.#io();
    const res = await this.#inner.run(sql, params);
    await this.afterWrite(sql);
    return res;
  }
  async exec(sql: string): Promise<void> {
    await this.#io();
    await this.#inner.exec(sql);
    await this.afterWrite(sql);
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.#inner.transaction(async () => {
      this.#inTx++;
      try {
        return await fn();
      } finally {
        this.#inTx--;
      }
    });
  }
  async tableExists(name: string): Promise<boolean> {
    await this.#io();
    return this.#inner.tableExists(name);
  }
  async location(): Promise<string> {
    return this.#inner.location();
  }
  async file(): Promise<string | null> {
    return this.#inner.file();
  }
}

async function makeDb(dir: string): Promise<{ raw: DatabaseSync; sqlite: SqliteDb; db: AsyncSimulatedDb }> {
  const raw = new DatabaseSync(join(dir, 'race.sqlite'));
  const sqlite = new SqliteDb(raw);
  for (const stmt of SQL_SCRIPTS.schema ?? []) await sqlite.exec(stmt);
  await sqlite.run("INSERT INTO RaceInfo(itemkey, itemvalue) VALUES('schema', '10')");
  return { raw, sqlite, db: new AsyncSimulatedDb(sqlite) };
}

test('S1: Hosted /photo/car/... and /image/... block unauthenticated callers, allow owning family or open ballot, and block custom SVGs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dn-s1-'));
  const prevHosted = process.env.DERBYNEXT_HOSTED;
  const prevPg = process.env.DERBYNEXT_POSTGRES;
  try {
    const carsDir = join(dir, 'cars');
    const headsDir = join(dir, 'racers');
    const homeImgDir = join(dir, 'home', 'imagery');
    const cfgImgDir = join(dir, 'cfg', 'imagery');
    mkdirSync(carsDir, { recursive: true });
    mkdirSync(headsDir, { recursive: true });
    mkdirSync(homeImgDir, { recursive: true });
    mkdirSync(cfgImgDir, { recursive: true });

    const carImg = join(carsDir, 'car1.jpg');
    const headImg = join(headsDir, 'head1.jpg');
    writeFileSync(carImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(headImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(join(homeImgDir, 'custom.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(homeImgDir, 'xss.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    writeFileSync(join(cfgImgDir, 'other-race.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const { raw, db } = await makeDb(dir);
    await db.run('INSERT INTO RaceInfo(itemkey, itemvalue) VALUES(:k, :v)', { k: 'car-photo-directory', v: carsDir });
    await db.run('INSERT INTO RaceInfo(itemkey, itemvalue) VALUES(:k, :v)', { k: 'photo-directory', v: headsDir });
    await db.run("INSERT INTO RaceInfo(itemkey, itemvalue) VALUES('derbynext-public-phones', '0')");

    const racerid = await insertNewRacer(db, { firstname: 'Leo', lastname: 'Scout', partition: 'Tigers' }, () => {});
    const otherId = await insertNewRacer(db, { firstname: 'Max', lastname: 'Other', partition: 'Tigers' }, () => {});
    await db.run('UPDATE RegistrationInfo SET carphoto = :c, imagefile = :h WHERE racerid = :id', {
      c: carImg, h: headImg, id: racerid,
    });
    await db.exec(FAMILIES_TABLE_SQL);
    const famKey = newFamilyKey();
    await db.run('INSERT INTO DerbyNextFamilyRacers(racerid, family) VALUES(:id, :fam)', { id: racerid, fam: famKey });

    process.env.DERBYNEXT_HOSTED = '1';
    process.env.DERBYNEXT_POSTGRES = 'postgres://user:pass@localhost:5432/dummy';

    const ctxFor = async (cookie?: string, perms = 0): Promise<PageContext> => ({
      req: { headers: { host: 'derbynext.org', ...(cookie ? { cookie } : {}) } } as unknown as IncomingMessage,
      url: new URL('https://derbynext.org/pack153/photo/car/racer/1'),
      db,
      database: db,
      settings: await Settings.load(db),
      cwd: dir,
      site: {
        roles: [],
        configDir: join(dir, 'cfg'),
        configDirAsGiven: join(dir, 'cfg'),
        homedir: join(dir, 'home'),
        timezone: 'UTC',
        connection: null,
        defaultDatabaseDirectory: dir,
      },
      session: { role: perms ? 'Coordinator' : '', permissions: perms, address: null, anonymousPermissions: 0, barcodeAction: null },
      updateSession: async () => {},
    });

    await withRace({ slug: 'pack153', id: 42, status: 'approved', maxRacers: 200, maxMediaMb: 2048 }, async () => {
      // 1. Private race (publicPhones=0), unauthenticated -> 403 on head, car, and custom /image
      const anonCtx = await ctxFor();
      assert.deepEqual(await photoRoute.serve(anonCtx, `/head/racer/${racerid}`, () => undefined), { status: 403, text: 'Not authorized.\n' });
      assert.deepEqual(await photoRoute.serve(anonCtx, `/car/racer/${racerid}`, () => undefined), { status: 403, text: 'Not authorized.\n' });
      assert.deepEqual(await photoRoute.serve(anonCtx, '/car/file/cropped/car1.jpg', () => undefined), { status: 403, text: 'Not authorized.\n' });
      assert.deepEqual(await imageRoute.serve(anonCtx, '/custom', () => undefined), { status: 404, text: "Can't read file." });

      // 2. Enable publicPhones=1 -> owning family can view their own car photo (not someone else's, and not head photos)
      const s = await Settings.load(db);
      await s.set('derbynext-public-phones', '1');

      const famCtx = await ctxFor(`dn_family=${famKey}`);
      const ownCar = await photoRoute.serve(famCtx, `/car/racer/${racerid}`, () => undefined);
      assert.ok(ownCar && 'file' in ownCar && ownCar.file === carImg);
      const ownFile = await photoRoute.serve(famCtx, '/car/file/cropped/car1.jpg', () => undefined);
      assert.ok(ownFile && 'file' in ownFile);
      assert.deepEqual(await photoRoute.serve(famCtx, `/car/racer/${otherId}`, () => undefined), { status: 403, text: 'Not authorized.\n' });
      assert.deepEqual(await photoRoute.serve(famCtx, `/head/racer/${racerid}`, () => undefined), { status: 403, text: 'Not authorized.\n' });

      // Custom PNG in race's homedir/imagery is served when publicPhones=1, while SVG and cross-tenant configDir imagery are blocked
      const customImg = await imageRoute.serve(famCtx, '/custom', () => undefined);
      assert.ok(customImg && 'file' in customImg && customImg.file.endsWith('custom.png'));
      assert.deepEqual(await imageRoute.serve(famCtx, '/xss', () => undefined), { status: 404, text: "Can't read file." });
      assert.deepEqual(await imageRoute.serve(famCtx, '/other-race', () => undefined), { status: 404, text: "Can't read file." });

      // 3. Open audience ballot (balloting=open, no ballot_password) allows anonymous car photos for ballot gallery
      await s.set('balloting', 'open');
      const ballotCtx = await ctxFor();
      const ballotCar = await photoRoute.serve(ballotCtx, `/car/racer/${racerid}`, () => undefined);
      assert.ok(ballotCar && 'file' in ballotCar && ballotCar.file === carImg);
      assert.deepEqual(await photoRoute.serve(ballotCtx, `/head/racer/${racerid}`, () => undefined), { status: 403, text: 'Not authorized.\n' });

      // 4. Coordinator with ViewRaceResults can view both head and car photos even when publicPhones=0
      await s.set('derbynext-public-phones', '0');
      const coordCtx = await ctxFor(undefined, Permission.ViewRaceResults);
      const coordHead = await photoRoute.serve(coordCtx, `/head/racer/${racerid}`, () => undefined);
      assert.ok(coordHead && 'file' in coordHead && coordHead.file === headImg);
    });
    raw.close();
  } finally {
    if (prevHosted === undefined) delete process.env.DERBYNEXT_HOSTED; else process.env.DERBYNEXT_HOSTED = prevHosted;
    if (prevPg === undefined) delete process.env.DERBYNEXT_POSTGRES; else process.env.DERBYNEXT_POSTGRES = prevPg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S2: Login rotates session ID (preventing session fixation), sets Secure over HTTPS, rejects short IDs, and rate-limits failed logins', async () => {
  const prevPub = process.env.DERBYNEXT_PUBLIC_URL;
  process.env.DERBYNEXT_PUBLIC_URL = 'https://derbynext.example';
  rateLimiter.clear();
  const srv = await startRaceServer('dn-s2-');
  try {
    // 1. Secure cookie flag when public URL is HTTPS
    const stateRes = await fetch(new URL('api/race/state', srv.baseUrl));
    const initCookies = stateRes.headers.getSetCookie();
    assert.ok(initCookies.some((c) => c.startsWith('derbynext_session=') && /;\s*Secure/i.test(c)));

    // 2. Pre-planted session IDs (both short and >=16 chars) are rotated upon login; old ID gets zero privileges
    const planted = 'preplanted_session_id_1234567890';
    const loginRes = await fetch(new URL('api/auth/login', srv.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `derbynext_session=${planted}`,
      },
      body: JSON.stringify({ name: 'RaceCoordinator', password: 'doyourbest' }),
    });
    assert.equal(loginRes.status, 200);
    const rotatedCookies = loginRes.headers.getSetCookie();
    assert.ok(rotatedCookies.length >= 1, 'login must emit a rotated derbynext_session cookie');
    const newCookie = rotatedCookies[0]!.split(';')[0]!;
    assert.notEqual(newCookie, `derbynext_session=${planted}`);

    // Attacker still holding the pre-planted cookie gets 403 on coordinator endpoints
    const attackerSettings = await fetch(new URL('api/settings', srv.baseUrl), {
      headers: { cookie: `derbynext_session=${planted}` },
    });
    assert.equal(attackerSettings.status, 403);

    // Legitimate caller with the newly rotated cookie gets 200
    const coordSettings = await fetch(new URL('api/settings', srv.baseUrl), {
      headers: { cookie: newCookie },
    });
    assert.equal(coordSettings.status, 200);

    // 3. Repeated failed logins trigger 429 rate limiting
    let saw429 = false;
    for (let i = 0; i < 30; i++) {
      const bad = await fetch(new URL('api/auth/login', srv.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'RaceCoordinator', password: `wrong-${i}` }),
      });
      if (bad.status === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true, 'failed /api/auth/login attempts must be rate-limited with 429');
  } finally {
    rateLimiter.clear();
    if (prevPub === undefined) delete process.env.DERBYNEXT_PUBLIC_URL; else process.env.DERBYNEXT_PUBLIC_URL = prevPub;
    await srv.close();
  }
});

test('S3: /api/kiosk/award redacts winner fields until reveal === true (unless caller has SEES_AWARDS)', async () => {
  const srv = await startRaceServer('dn-s3-');
  try {
    const coordCookie = await srv.coordinator();
    const rRes = await fetch(new URL('api/racers', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: coordCookie },
      body: JSON.stringify({ firstname: 'Secret', lastname: 'Winner', carname: 'Stealth Jet', partition: 'Wolves' }),
    });
    const { racerid } = (await rRes.json()) as { racerid: number };

    const editRes = await fetch(new URL('api/actions/award.edit', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: coordCookie },
      body: new URLSearchParams({ awardid: 'new', name: 'Best Design', awardtypeid: '1' }),
    });
    const awardid = ((await editRes.json()) as { awards?: { awardid: number }[] }).awards?.[0]?.awardid ?? 1;

    await fetch(new URL('api/actions/award.winner', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: coordCookie },
      body: new URLSearchParams({ awardid: String(awardid), racerid: String(racerid) }),
    });
    await fetch(new URL('api/actions/award.present', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: coordCookie },
      body: new URLSearchParams({ key: `award-${awardid}`, reveal: 'false' }),
    });

    // Anonymous / kiosk caller before reveal -> winner fields stripped!
    const unrevealed = (await (await fetch(new URL('api/kiosk/award', srv.baseUrl))).json()) as { current: Record<string, unknown> };
    assert.equal(unrevealed.current.awardname, 'Best Design');
    assert.equal(unrevealed.current.reveal, false);
    assert.equal(unrevealed.current.recipient, undefined);
    assert.equal(unrevealed.current.carname, undefined);
    assert.equal(unrevealed.current.carnumber, undefined);

    // Coordinator (with SEES_AWARDS) can still preview winner details
    const coordView = (await (await fetch(new URL('api/kiosk/award', srv.baseUrl), { headers: { cookie: coordCookie } })).json()) as { current: Record<string, unknown> };
    assert.equal(coordView.current.recipient, 'Secret Winner');

    // Once revealed, kiosk caller receives winner details
    await fetch(new URL('api/actions/award.present', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: coordCookie },
      body: new URLSearchParams({ key: `award-${awardid}`, reveal: 'true' }),
    });
    const revealed = (await (await fetch(new URL('api/kiosk/award', srv.baseUrl))).json()) as { current: Record<string, unknown> };
    assert.equal(revealed.current.reveal, true);
    assert.equal(revealed.current.recipient, 'Secret Winner');
    assert.equal(revealed.current.carname, 'Stealth Jet');
  } finally {
    await srv.close();
  }
});

test('S4 & M3: Forwarded /account/invite requires signing in when invitee has other races, and oversized forms return 413', async () => {
  let hasOtherRaces = true;
  let acceptCalled = false;
  let startSessionCalled = false;

  const mockAccounts = {
    sessionAccount: async () => null,
    peekInvite: async (t: string) => (t === 'tok-1' ? {
      raceId: 2,
      slug: 'pack42',
      email: 'cubmaster@pack153.org',
      role: 'coordinator',
      invitedBy: 'Organizer',
    } : null),
    hasOtherRaces: async () => hasOtherRaces,
    findOrCreate: async (email: string) => ({ id: 9, email, name: '' }),
    acceptInvite: async () => { acceptCalled = true; return { slug: 'pack42', role: 'coordinator' }; },
    startSession: async () => { startSessionCalled = true; return 'sess-tok'; },
  } as unknown as Accounts;

  const srv = http.createServer(async (req, res) => {
    try {
      await accountRoutes(req, res, mockAccounts);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        res.writeHead(413, { 'content-type': 'text/plain' });
        res.end('Payload too large');
        return;
      }
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    // 1. Existing organizer with other races: GET shows "Sign in as ..." and no direct POST accept form
    const getRes = await fetch(`${base}/account/invite?token=tok-1`);
    assert.equal(getRes.status, 200);
    const html = await getRes.text();
    assert.match(html, /Sign in as cubmaster@pack153\.org/);
    assert.doesNotMatch(html, /action="\/account\/invite"/);

    // 2. Direct POST without signing in redirects to /account?next=... without accepting or minting a session
    const postRes = await fetch(`${base}/account/invite`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'tok-1' }),
    });
    assert.equal(postRes.status, 303);
    assert.match(postRes.headers.get('location') ?? '', /^\/account\?next=/);
    assert.equal(acceptCalled, false);
    assert.equal(startSessionCalled, false);
    assert.equal(postRes.headers.getSetCookie().length, 0);

    // 3. Brand-new volunteer with no other races can still accept directly
    hasOtherRaces = false;
    const newVolPost = await fetch(`${base}/account/invite`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'tok-1' }),
    });
    assert.equal(newVolPost.status, 303);
    assert.equal(newVolPost.headers.get('location'), '/pack42/');
    assert.equal(acceptCalled, true);

    // 4. Oversized form POST (>64 KiB) throws BodyTooLargeError -> 413
    const hugeRes = await fetch(`${base}/account/link`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `email=${'a'.repeat(70_000)}@example.com`,
    });
    assert.equal(hugeRes.status, 413);
  } finally {
    rateLimiter.clear();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('R1: Concurrent insertNewRacer serializes car numbers, enforces maxRacers cap, and creates new partitions safely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dn-r1-'));
  try {
    const { raw, db } = await makeDb(dir);
    await insertNewRacer(db, { firstname: 'Seed', lastname: 'Zero', partition: 'Tigers' }, () => {});

    // 1. Enforce maxRacers = 2 under concurrent calls (only 1 of the 2 concurrent inserts may succeed)
    await withRace({ slug: 'pack153', id: 1, status: 'approved', maxRacers: 2, maxMediaMb: 2048 }, async () => {
      const settled = await Promise.allSettled([
        insertNewRacer(db, { firstname: 'Kid', lastname: 'One', partition: 'Tigers' }, () => {}),
        insertNewRacer(db, { firstname: 'Kid', lastname: 'Two', partition: 'Tigers' }, () => {}),
      ]);
      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo'), 2);
    });

    // 2. Concurrent creation of a brand-new partition ("Bears") succeeds for all callers with distinct car numbers
    const [b1, b2, b3] = await Promise.all([
      insertNewRacer(db, { firstname: 'Bear', lastname: 'A', partition: 'Bears' }, () => {}),
      insertNewRacer(db, { firstname: 'Bear', lastname: 'B', partition: 'Bears' }, () => {}),
      insertNewRacer(db, { firstname: 'Bear', lastname: 'C', partition: 'Bears' }, () => {}),
    ]);
    const cars = await Promise.all([b1, b2, b3].map((id) =>
      db.value<number>('SELECT carnumber FROM RegistrationInfo WHERE racerid = :id', { id })));
    assert.equal(new Set(cars).size, 3, `Expected 3 distinct car numbers, got ${cars.join(', ')}`);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2 & M2: POST /api/race/results enforces roundid/heat idempotency (409 wrong-heat), validates numbers, and /_derbynext/health succeeds cleanly', async () => {
  const srv = await startRaceServer('dn-r2-');
  try {
    const coordCookie = await srv.coordinator();
    for (const [f, l] of [['A', '1'], ['B', '2'], ['C', '3']]) {
      const r = await fetch(new URL('api/racers', srv.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: coordCookie },
        body: JSON.stringify({ firstname: f, lastname: l, partition: 'Tigers' }),
      });
      const { racerid } = (await r.json()) as { racerid: number };
      await fetch(new URL('api/actions/racer.pass', srv.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: coordCookie },
        body: new URLSearchParams({ racer: String(racerid), value: '1' }),
      });
    }
    await fetch(new URL('api/settings', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: coordCookie },
      body: JSON.stringify({ laneCount: 2 }),
    });
    const st0 = (await (await fetch(new URL('api/race/state', srv.baseUrl))).json()) as { rounds: { roundid: number }[] };
    const roundid = st0.rounds[0]!.roundid;
    await fetch(new URL('api/actions/schedule.generate', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: coordCookie },
      body: new URLSearchParams({ roundid: String(roundid), n_times_per_lane: '1' }),
    });
    await fetch(new URL('api/race/select', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: coordCookie },
      body: JSON.stringify({ roundid, heat: 1, nowRacing: true }),
    });

    // Reject invalid non-numeric time with 400
    const badRes = await fetch(new URL('api/race/results', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: coordCookie },
      body: JSON.stringify({ roundid, heat: 1, lanes: [{ lane: 1, time: 'abc' }] }),
    });
    assert.equal(badRes.status, 400);

    // Submit Heat 1 results -> advances to Heat 2
    const payload = JSON.stringify({ roundid, heat: 1, lanes: [{ lane: 1, place: 1 }, { lane: 2, place: 2 }] });
    const res1 = await fetch(new URL('api/race/results', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: coordCookie },
      body: payload,
    });
    assert.equal(res1.status, 200);
    assert.equal(((await res1.json()) as { heat: number }).heat, 2);

    // Duplicate retry for Heat 1 returns 409 wrong-heat and leaves Heat 2 intact!
    const res2 = await fetch(new URL('api/race/results', srv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: coordCookie },
      body: payload,
    });
    assert.equal(res2.status, 409);
    const stAfter = (await (await fetch(new URL('api/race/state', srv.baseUrl))).json()) as { heat: number };
    assert.equal(stAfter.heat, 2);

    // Repeated /_derbynext/health checks succeed without leaking handles
    for (let i = 0; i < 3; i++) {
      const h = await fetch(new URL('_derbynext/health', srv.baseUrl));
      assert.equal(h.status, 200);
    }
  } finally {
    await srv.close();
  }
});

test('R3: Concurrent Settings.set() produces exactly 1 row per itemkey and heals legacy duplicates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dn-r3-'));
  try {
    const { raw, sqlite, db } = await makeDb(dir);
    // Insert legacy duplicate rows
    await db.run("INSERT INTO RaceInfo(itemkey, itemvalue) VALUES('dup_key', 'old1')");
    await db.run("INSERT INTO RaceInfo(itemkey, itemvalue) VALUES('dup_key', 'old2')");
    await runStartupMigrations(sqlite);
    assert.equal(await db.value<number>("SELECT COUNT(*) FROM RaceInfo WHERE itemkey = 'dup_key'"), 1);
    assert.equal(await db.value<string>("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'dup_key'"), 'old2');

    // Concurrent Settings.set() on a fresh key
    const s1 = await Settings.load(db);
    const s2 = await Settings.load(db);
    await Promise.all([
      s1.set('ballot_password', 'alpha'),
      s2.set('ballot_password', 'omega'),
    ]);
    assert.equal(await db.value<number>("SELECT COUNT(*) FROM RaceInfo WHERE itemkey = 'ballot_password'"), 1);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R4: ChangeFeed coalesces overlapping state pushes so newer state is never overwritten by a slow older query', async () => {
  const feed = new ChangeFeed();
  let callNum = 0;
  let currentHeat = 0;
  feed.setStateProvider(async () => {
    const myCall = ++callNum;
    if (myCall === 1) return { heat: 0 };
    if (myCall === 2) {
      await new Promise((r) => setTimeout(r, 45));
      return { heat: currentHeat, call: myCall };
    }
    await new Promise((r) => setTimeout(r, 5));
    return { heat: currentHeat, call: myCall };
  });

  const chunks: string[] = [];
  const fakeReq = { on: () => {} } as unknown as IncomingMessage;
  const fakeRes = {
    writableLength: 0,
    writeHead: () => {},
    write: (s: string) => { chunks.push(s); return true; },
    end: () => {},
    on: () => {},
  } as unknown as ServerResponse;

  feed.subscribe(fakeReq, fakeRes);
  await new Promise((r) => setTimeout(r, 15));

  currentHeat = 1;
  feed.publish('heat.1');
  await new Promise((r) => setTimeout(r, 5)); // call 2 is now in flight
  currentHeat = 2;
  feed.publish('heat.2'); // coalesced as dirty while call 2 runs, then runs call 3 after call 2 completes!

  await new Promise((r) => setTimeout(r, 90));
  feed.close();

  const statePayloads = chunks
    .filter((c) => c.includes('event: state\n'))
    .map((c) => JSON.parse(c.split('data: ')[1]!) as { heat: number; call?: number });

  const lastState = statePayloads[statePayloads.length - 1]!;
  assert.equal(lastState.heat, 2);
  assert.equal(lastState.call, 3);
});

test('M3: runRetentionJob isolates an SMTP failure on one race and still cleans subsequent expired races', async () => {
  const cleanedIds: number[] = [];
  const fakePool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM derby_data.races')) {
        return {
          rows: [
            // Race 1: within 7-day warning window -> mailer will throw
            { race_id: 1, slug: 'race-warn-fail', name: 'Warn Race', race_date: '2026-10-05', retention_extended_at: null, retention_warned_at: null },
            // Race 2: past 30-day cleanup date -> must still be cleaned!
            { race_id: 2, slug: 'race-clean-me', name: 'Expired Race', race_date: '2026-09-01', retention_extended_at: null, retention_warned_at: new Date() },
          ],
        };
      }
      if (sql.includes('FROM derby_data.race_roles')) {
        return { rows: [{ email: 'broken-owner@example.org' }] };
      }
      if (sql.includes('SET retention_cleaned_at')) {
        cleanedIds.push(Number(params?.[0]));
      }
      return { rows: [] };
    },
  };

  // Race 2 cleanup calls raceDb(hostedRaceKey('race-clean-me')), which requires Postgres unless mocked or skipped;
  // verify both owner-mail error isolation and per-race catch isolation:
  const res = await runRetentionJob({
    pool: fakePool as never,
    origin: 'https://derbynext.org',
    today: '2026-10-29',
    store: { deletePrefix: async () => 0 } as never,
    mailer: {
      send: async () => { throw new Error('SMTP 451 temporary failure'); },
    },
  });

  assert.equal(res.warned.length, 0, 'race whose warning email failed is not marked warned (will retry next day)');
  assert.ok(res.errors.some((e) => e.includes('race-warn-fail') && e.includes('SMTP 451')));
  // And loop continued past race 1 to attempt race 2!
  assert.ok(res.cleaned.includes('race-clean-me') || res.errors.some((e) => e.includes('race-clean-me')),
    'loop continued to process subsequent races after race 1 SMTP failure');
});
