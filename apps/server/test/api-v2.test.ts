import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppContext, sqlitePath } from '../src/app-context.ts';
import { deviceKioskAddress, hostedAccounts, hostedDevices } from '../src/accounts/race-access.ts';
import { hosted, raceDb, raceIdForSlug } from '../src/db/race-db.ts';
import { racePathFor } from './race-base.ts';
import { Settings } from '../src/db/settings.ts';
import { getLiveRaceState } from '../src/domain/live-state.ts';
import { diskFiles, setWebsiteFiles } from '../src/http/static-files.ts';
import { ChangeFeed } from '../src/live/change-feed.ts';
import { buildPages } from '../src/pages/index.ts';
import { buildRegistry } from '../src/routes/index.ts';
import { createServer } from '../src/server.ts';
import { sessionStoreFor } from '../src/session/store.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';

class ApiClient {
  private cookies = new Map<string, string>();
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private storeCookies(res: Response): string[] {
    const headers = res.headers as unknown as { getSetCookie?: () => string[] };
    const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const first = raw.split(';', 1)[0];
      const eqIdx = first.indexOf('=');
      if (eqIdx > 0) this.cookies.set(first.slice(0, eqIdx), first.slice(eqIdx + 1));
    }
    return setCookies;
  }

  hasCookie(name: string): boolean {
    return this.cookies.has(name);
  }

  clearCookies(): void {
    this.cookies.clear();
  }

  async get(path: string): Promise<Response> {
    const headers: Record<string, string> = {};
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    const res = await fetch(new URL(path, this.baseUrl), { headers });
    this.storeCookies(res);
    return res;
  }

  async postJson(path: string, body: unknown): Promise<{ res: Response; setCookies: string[] }> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    const res = await fetch(new URL(path, this.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const setCookies = this.storeCookies(res);
    return { res, setCookies };
  }
}

let tempRoot = '';
let server: http.Server;
let baseUrl = '';
let racePath = '/';
let dbPath = '';
let racerId = 0;

before(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'derbynext-api-v2-'));
  const configDir = join(tempRoot, 'config');
  const dataDir = join(tempRoot, 'data');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  ensureRace({ configDir, dataDir });
  const websiteDir = fileURLToPath(new URL('../../../website', import.meta.url));
  setWebsiteFiles(diskFiles(websiteDir));

  const store = sessionStoreFor(join(configDir, 'sessions.sqlite'));
  const readEnvironment = () => readInstallation({ cwd: websiteDir, configDir, dataDir, timezone: 'UTC' });
  const app = new AppContext(store, readEnvironment);
  const registry = buildRegistry({ app, log: () => {} });
  const pages = { pages: buildPages(), env: app.pageEnvironment() };

  const env = readEnvironment();
  dbPath = sqlitePath(env.connection) ?? '';
  assert.ok(dbPath, 'expected sqlite dbPath');
  racePath = await racePathFor(dbPath);
  const rawDb = await raceDb(dbPath);
  await rawDb.run("INSERT INTO Partitions (partitionid, name, sortorder) VALUES (1, 'Lions', 1) ON CONFLICT DO NOTHING");
  await rawDb.run("INSERT INTO Classes (classid, class, sortorder) VALUES (1, 'Lions', 1) ON CONFLICT DO NOTHING");
  await rawDb.run("INSERT INTO Ranks (rankid, rank, classid, sortorder) VALUES (1, 'Lions', 1, 1) ON CONFLICT DO NOTHING");
  racerId = Number(await rawDb.value<number>('INSERT INTO RegistrationInfo (carnumber, lastname, firstname, carname, partitionid, classid, rankid, passedinspection, exclude)'
    + " VALUES (101, 'Racer', 'Ada', 'Rocket', 1, 1, 1, 0, 0) RETURNING racerid"));
  assert.ok(racerId > 0, 'expected inserted racerId');

  const changes = new ChangeFeed();
  changes.setStateProvider(async () => {
    const curEnv = readEnvironment();
    const resolved = sqlitePath(curEnv.connection);
    if (!curEnv.configured || !resolved) return null;
    const db = await raceDb(resolved);
    return await getLiveRaceState(db, await Settings.load(db));
  });

  const created = createServer({
    app,
    changes,
    staticFiles: diskFiles(websiteDir),
    pages,
    registry,
    log: () => {},
  });
  server = created.server;

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}${racePath}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

test('modern shell pages and CSS load cleanly', async () => {
  const client = new ApiClient(baseUrl);

  const home = await client.get('./');
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /derbynext\.css/);
  assert.match(homeHtml, /derbynext\.js/);
  assert.match(homeHtml, /dn-app/);

  const login = await client.get('login');
  assert.equal(login.status, 200);
  const loginHtml = await login.text();
  assert.match(loginHtml, /id="dn-login-form"/);

  const kiosk = await client.get('kiosk/now-racing');
  assert.equal(kiosk.status, 200);
  const kioskHtml = await kiosk.text();
  assert.match(kioskHtml, /id="dn-kiosk-app"[^>]*data-page="kiosks\/now-racing.kiosk"/);

  const css = await client.get('/css/derbynext.css');
  assert.equal(css.status, 200);
  const cssText = await css.text();
  assert.match(cssText, /--dn-bg/);
});

test('POST /api/auth/login enforces password and sets derbynext_session', async () => {
  const client = new ApiClient(baseUrl);

  const bad = await client.postJson('api/auth/login', {
    name: 'RaceCoordinator',
    password: 'wrong-password',
  });
  assert.equal(bad.res.status, 401);

  const good = await client.postJson('api/auth/login', {
    name: 'RaceCoordinator',
    password: 'doyourbest',
  });
  assert.equal(good.res.status, 200);
  const body = (await good.res.json()) as { role?: string; permissions?: number };
  assert.equal(body.role, 'RaceCoordinator');
  assert.notEqual(body.permissions ?? 0, 0);
  assert.ok(client.hasCookie('derbynext_session'), 'expected derbynext_session cookie');
});

test('GET /api/race/state, GET /api/racers, and POST /api/checkin enforce auth and update DB', async () => {
  const anon = new ApiClient(baseUrl);

  const stateRes = await anon.get('api/race/state');
  assert.equal(stateRes.status, 200);
  const state = (await stateRes.json()) as { timer?: { lanes?: number }; lanes?: unknown[]; nowRacing?: boolean };
  assert.equal(typeof state.timer?.lanes, 'number');
  assert.ok(Array.isArray(state.lanes));
  assert.equal(typeof state.nowRacing, 'boolean');

  const racersAnon = await anon.get('api/racers');
  assert.equal(racersAnon.status, 200);

  const checkinAnon = await anon.postJson('api/checkin', { racerid: racerId, passed: true });
  assert.equal(checkinAnon.res.status, 403);

  const login = await anon.postJson('api/auth/login', {
    name: 'RaceCoordinator',
    password: 'doyourbest',
  });
  assert.equal(login.res.status, 200);

  const racersAuth = await anon.get('api/racers');
  assert.equal(racersAuth.status, 200);
  const racersJson = (await racersAuth.json()) as { racers: Array<{ racerid: number; passed: boolean }> };
  const target = racersJson.racers.find((r) => r.racerid === racerId);
  assert.ok(target, 'expected seeded racer in /api/racers');
  assert.equal(target.passed, false);

  const checkinAuth = await anon.postJson('api/checkin', { racerid: racerId, passed: true });
  assert.equal(checkinAuth.res.status, 200);
  const checkinJson = (await checkinAuth.res.json()) as { racerid: number; passed: boolean };
  assert.equal(checkinJson.racerid, racerId);
  assert.equal(checkinJson.passed, true);

  const rawDb = await raceDb(dbPath);
  const passedVal = (await rawDb.one('SELECT passedinspection FROM RegistrationInfo WHERE racerid = ?', [racerId])) as
    | { passedinspection: number }
    | undefined;
  assert.equal(passedVal?.passedinspection, 1);
});

test('ChangeFeed SSE streams initial event: state snapshot', async () => {
  const controller = new AbortController();
  const res = await fetch(new URL('_derbynext/changes', baseUrl), { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);

  const reader = res.body?.getReader();
  assert.ok(reader, 'expected readable SSE body');

  let text = '';
  const decoder = new TextDecoder();
  try {
    while (!text.includes('event: state')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    controller.abort();
  }

  assert.match(text, /event: state\ndata: \{.*"nowRacing":/);
});

test('Slice 2: /checkin and /coordinator pages enforce auth and race control APIs manage heats', async () => {
  const client = new ApiClient(baseUrl);

  const checkinAnon = await client.get('checkin');
  assert.equal(checkinAnon.status, 403);
  const coordAnon = await client.get('coordinator');
  assert.equal(coordAnon.status, 403);

  const selectAnon = await client.postJson('api/race/select', { nowRacing: true });
  assert.equal(selectAnon.res.status, 403);

  const login = await client.postJson('api/auth/login', {
    name: 'RaceCoordinator',
    password: 'doyourbest',
  });
  assert.equal(login.res.status, 200);

  const checkinAuth = await client.get('checkin');
  assert.equal(checkinAuth.status, 200);
  assert.match(await checkinAuth.text(), /id="dn-checkin-root"/);

  const coordAuth = await client.get('coordinator');
  assert.equal(coordAuth.status, 200);
  assert.match(await coordAuth.text(), /id="dn-coordinator-root"/);

  const rawDb = await raceDb(dbPath);
  await rawDb.run("INSERT INTO Partitions (partitionid, name, sortorder) VALUES (1, 'Lions', 1) ON CONFLICT DO NOTHING");
  await rawDb.run("INSERT INTO Classes (classid, class, sortorder) VALUES (1, 'Lions', 1) ON CONFLICT DO NOTHING");
  await rawDb.run("INSERT INTO Ranks (rankid, rank, classid, sortorder) VALUES (1, 'Lions', 1, 1) ON CONFLICT DO NOTHING");
  const racer2 = Number(await rawDb.value<number>('INSERT INTO RegistrationInfo (carnumber, lastname, firstname, carname, partitionid, classid, rankid, passedinspection, exclude)'
    + " VALUES (102, 'Tester', 'Grace', 'Comet', 1, 1, 1, 1, 0) RETURNING racerid"));
  await rawDb.run('INSERT INTO Rounds (roundid, round, classid, phase) VALUES (1, 1, 1, 0) ON CONFLICT DO NOTHING');
  await rawDb.run('INSERT INTO Roster (roundid, classid, racerid) VALUES (1, 1, ?) ON CONFLICT DO NOTHING', [racerId]);
  await rawDb.run('INSERT INTO Roster (roundid, classid, racerid) VALUES (1, 1, ?) ON CONFLICT DO NOTHING', [racer2]);
  await rawDb.run('INSERT INTO RaceChart (roundid, heat, lane, racerid, classid) VALUES (1, 1, 1, ?, 1)', [racerId]);
  await rawDb.run('INSERT INTO RaceChart (roundid, heat, lane, racerid, classid) VALUES (1, 1, 2, ?, 1)', [racer2]);
  await rawDb.run('INSERT INTO RaceChart (roundid, heat, lane, racerid, classid) VALUES (1, 2, 1, ?, 1)', [racer2]);
  await rawDb.run('INSERT INTO RaceChart (roundid, heat, lane, racerid, classid) VALUES (1, 2, 2, ?, 1)', [racerId]);

  const selected = await client.postJson('api/race/select', { roundid: 1, heat: 1, nowRacing: true });
  assert.equal(selected.res.status, 200);
  const sJson = (await selected.res.json()) as {
    roundid: number;
    heat: number;
    nowRacing: boolean;
    lanes: Array<{ lane: number }>;
    rounds: Array<{ roundid: number; isCurrent: boolean }>;
  };
  assert.equal(sJson.roundid, 1);
  assert.equal(sJson.heat, 1);
  assert.equal(sJson.nowRacing, true);
  assert.equal(sJson.lanes.length, 2);
  assert.ok(sJson.rounds.some((r) => r.roundid === 1 && r.isCurrent));

  const recorded = await client.postJson('api/race/results', {
    lanes: [
      { lane: 1, time: '3.123' },
      { lane: 2, time: '3.456' },
    ],
  });
  assert.equal(recorded.res.status, 200);
  const recJson = (await recorded.res.json()) as { heat: number };
  assert.equal(recJson.heat, 2);

  const rerun = await client.postJson('api/race/rerun', { heat: 'last' });
  assert.equal(rerun.res.status, 200);
  const rerunJson = (await rerun.res.json()) as { heat: number; lanes: Array<{ finishTime: string | number | null }> };
  assert.equal(rerunJson.heat, 1);
  assert.equal(rerunJson.lanes[0]?.finishTime ?? '', '');
});

test('Slice 3: /ondeck, /standings, /settings, and schedule generation APIs', async () => {
  const client = new ApiClient(baseUrl);

  assert.equal((await client.get('ondeck')).status, 200);
  // Standings need VIEW_RACE_RESULTS, as in DerbyNet, which guests have by default.
  assert.equal((await client.get('standings')).status, 200);
  assert.equal((await client.get('api/standings')).status, 200);
  assert.equal((await client.get('settings')).status, 403);
  assert.equal((await client.get('api/settings')).status, 403);

  const ondeckRes = await client.get('api/ondeck');
  assert.equal(ondeckRes.status, 200);
  const ondeck = (await ondeckRes.json()) as { chart: unknown[]; laneCount: number };
  assert.ok(Array.isArray(ondeck.chart));

  const login = await client.postJson('api/auth/login', {
    name: 'RaceCoordinator',
    password: 'doyourbest',
  });
  assert.equal(login.res.status, 200);

  assert.equal((await client.get('standings')).status, 200);
  const standingsRes = await client.get('api/standings');
  assert.equal(standingsRes.status, 200);
  const standings = (await standingsRes.json()) as { catalog: unknown[]; rows: unknown[] };
  assert.ok(Array.isArray(standings.catalog));
  assert.ok(Array.isArray(standings.rows));

  const settingsPage = await client.get('settings');
  assert.equal(settingsPage.status, 200);
  assert.match(await settingsPage.text(), /id="dn-settings-root"/);

  const updated = await client.postJson('api/settings', {
    laneCount: 4,
    dropSlowest: true,
    useMasterSched: false,
    trackLength: 42,
  });
  assert.equal(updated.res.status, 200);
  const updJson = (await updated.res.json()) as { laneCount: number; dropSlowest: boolean; trackLength: number };
  assert.equal(updJson.laneCount, 4);
  assert.equal(updJson.dropSlowest, true);
  assert.equal(updJson.trackLength, 42);

  const ondeckPopulated = (await (await client.get('api/ondeck')).json()) as { chart: unknown[] };
  assert.ok(ondeckPopulated.chart.length > 0);

  const rawDb = await raceDb(dbPath);
  await rawDb.run('INSERT INTO Rounds (roundid, round, classid, phase) VALUES (2, 2, 1, 0) ON CONFLICT DO NOTHING');
  const racers = (await rawDb.all('SELECT racerid FROM RegistrationInfo LIMIT 2')) as Array<{ racerid: number }>;
  for (const r of racers) {
    await rawDb.run('INSERT INTO Roster (roundid, classid, racerid) VALUES (2, 1, ?) ON CONFLICT DO NOTHING', [r.racerid]);
  }

  const gen = await client.postJson('api/schedule/generate', { roundid: 2 });
  assert.equal(gen.res.status, 200);
  const genJson = (await gen.res.json()) as { rounds: Array<{ roundid: number; heatsScheduled: number }> };
  const round2 = genJson.rounds.find((r) => r.roundid === 2);
  assert.ok(round2 && round2.heatsScheduled > 0, 'expected generated heats for round 2');

  const unsched = await client.postJson('api/schedule/unschedule', { roundid: 2 });
  assert.equal(unsched.res.status, 200);
  const unschedJson = (await unsched.res.json()) as { rounds: Array<{ roundid: number; heatsScheduled: number }> };
  const round2After = unschedJson.rounds.find((r) => r.roundid === 2);
  assert.equal(round2After?.heatsScheduled, 0);
});

test('Slice 4: /kiosk-dashboard, /history, /awards and their APIs', async () => {
  const client = new ApiClient(baseUrl);

  assert.equal((await client.get('kiosk-dashboard')).status, 403);
  assert.equal((await client.get('history')).status, 403);
  assert.equal((await client.get('awards')).status, 403);
  assert.equal((await client.get('api/kiosks')).status, 403);
  assert.equal((await client.get('api/history')).status, 403);
  assert.equal((await client.get('api/awards')).status, 403);

  const login = await client.postJson('api/auth/login', {
    name: 'RaceCoordinator',
    password: 'doyourbest',
  });
  assert.equal(login.res.status, 200);

  assert.equal((await client.get('kiosk-dashboard')).status, 200);
  assert.equal((await client.get('history')).status, 200);
  assert.equal((await client.get('awards')).status, 200);

  const rawDb = await raceDb(dbPath);
  const nowSec = Math.floor(Date.now() / 1000);
  await rawDb.run("INSERT INTO Kiosks (address, name, page, last_contact) VALUES ('10.0.0.5', 'Pit TV', 'kiosks/now-racing.kiosk', ?) ON CONFLICT DO NOTHING", [nowSec]);

  const kiosksRes = await client.get('api/kiosks');
  assert.equal(kiosksRes.status, 200);
  const kiosksJson = (await kiosksRes.json()) as { kiosks: Array<{ address: string; page: string }> };
  assert.ok(kiosksJson.kiosks.some((k) => k.address === '10.0.0.5'));

  const assignRes = await client.postJson('api/kiosks/assign', { address: '10.0.0.5', page: 'kiosks/ondeck.kiosk', reload: true });
  assert.equal(assignRes.res.status, 200);
  const assignJson = (await assignRes.res.json()) as { kiosks: Array<{ address: string; page: string }> };
  assert.equal(assignJson.kiosks.find((k) => k.address === '10.0.0.5')?.page, 'kiosks/ondeck.kiosk');

  const histRes = await client.get('api/history');
  assert.equal(histRes.status, 200);
  const histJson = (await histRes.json()) as { bias: { lanes: unknown[] }; events: unknown[] };
  assert.ok(Array.isArray(histJson.bias.lanes));
  assert.ok(Array.isArray(histJson.events));

  const awardsRes = await client.get('api/awards');
  assert.equal(awardsRes.status, 200);
  const awardsJson = (await awardsRes.json()) as { awards: Array<{ awardkey: string }> };
  assert.ok(Array.isArray(awardsJson.awards));

  const presentRes = await client.postJson('api/awards/present', { key: 'speed-1-1', reveal: true });
  assert.equal(presentRes.res.status, 200);
  const presentJson = (await presentRes.res.json()) as { currentKey: string; revealed: boolean };
  assert.equal(presentJson.currentKey, 'speed-1-1');
  assert.equal(presentJson.revealed, true);
});

test('Slice 5: /setup, /photos, /judging, /racer-results, /export, /print, /about and their APIs', async () => {
  const client = new ApiClient(baseUrl);

  assert.equal((await client.get('about')).status, 200);
  assert.equal((await client.get('racer-results')).status, 200);
  assert.equal((await client.get('export')).status, 200);
  assert.equal((await client.get('setup')).status, 403);
  assert.equal((await client.get('photos?repo=head')).status, 403);
  assert.equal((await client.get('judging')).status, 403);
  assert.equal((await client.get('print')).status, 403);
  assert.equal((await client.get('api/judging')).status, 403);
  assert.equal((await client.get('api/photos')).status, 403);

  const login = await client.postJson('api/auth/login', {
    name: 'RaceCoordinator',
    password: 'doyourbest',
  });
  assert.equal(login.res.status, 200);

  for (const path of ['setup', 'photos?repo=head', 'photos?repo=car', 'judging', 'racer-results', 'export', 'print', 'about']) {
    assert.equal((await client.get(path)).status, 200, `expected 200 for ${path}`);
  }

  const rrRes = await client.get('api/racer-results');
  assert.equal(rrRes.status, 200);
  const rrJson = (await rrRes.json()) as { racers: unknown[] };
  assert.ok(rrJson.racers.length > 0);

  const expRes = await client.get('api/export');
  assert.equal(expRes.status, 200);
  const expJson = (await expRes.json()) as { sheets: Array<{ key: string; rows: unknown[][] }> };
  assert.ok(expJson.sheets.some((s) => s.key === 'roster'));

  const photosRes = await client.get('api/photos?repo=head');
  assert.equal(photosRes.status, 200);
  const photosJson = (await photosRes.json()) as { repo: string; racers: unknown[] };
  assert.equal(photosJson.repo, 'head');
  assert.ok(photosJson.racers.length > 0);

  const rawDb = await raceDb(dbPath);
  await rawDb.run("INSERT INTO Awards (awardid, awardname, awardtypeid, sort) VALUES (99, 'Best Design', 1, 1) ON CONFLICT DO NOTHING");

  const judgingRes = await client.get('api/judging');
  assert.equal(judgingRes.status, 200);
  const judgingJson = (await judgingRes.json()) as { awards: Array<{ awardid: number }>; racers: unknown[] };
  assert.ok(judgingJson.awards.some((a) => a.awardid === 99));

  const assignRes = await client.postJson('api/judging/assign', { awardid: 99, racerid: racerId });
  assert.equal(assignRes.res.status, 200);
  const assignJson = (await assignRes.res.json()) as { awards: Array<{ awardid: number; racerid: number | null }> };
  assert.equal(assignJson.awards.find((a) => a.awardid === 99)?.racerid, racerId);
});





test('Kiosk Dashboard: naming a screen puts it in the current scene; choosing a page leaves the scene', async () => {
  const screen = new ApiClient(baseUrl);
  assert.equal((await screen.get('api/queries/poll.kiosk?address=tv-1')).status, 200);

  const client = new ApiClient(baseUrl);
  await client.postJson('api/auth/login', { name: 'RaceCoordinator', password: 'doyourbest' });

  type Kiosks = {
    currentScene: string;
    kiosks: { address: string; name: string; page: string }[];
    scenes: { sceneid: number; name: string; kiosks: { name: string; page: string; pageName: string }[] }[];
  };
  const listing = (await (await client.get('api/kiosks')).json()) as Kiosks;
  const racing = listing.scenes.find((s) => s.name === 'Racing');
  assert.ok(racing, 'expected the default Racing scene');
  assert.ok(racing.kiosks.some((k) => k.name === 'Main' && k.page === 'kiosks/now-racing.kiosk'));

  await client.postJson('api/kiosks/assign', { sceneid: racing.sceneid });
  const named = (await (await client.postJson('api/kiosks/assign', { address: 'tv-1', name: '  Main ' })).res.json()) as Kiosks;
  const tv = named.kiosks.find((k) => k.address === 'tv-1');
  assert.equal(tv?.name, 'Main');
  assert.equal(tv?.page, 'kiosks/now-racing.kiosk', 'a newly named screen takes its page in the current scene');
  assert.equal(named.currentScene, String(racing.sceneid));

  const moved = (await (await client.postJson('api/kiosks/assign', { address: 'tv-1', page: 'kiosks/standings.kiosk' })).res.json()) as Kiosks;
  assert.equal(moved.kiosks.find((k) => k.address === 'tv-1')?.page, 'kiosks/standings.kiosk');
  assert.equal(moved.currentScene, '', 'screens no longer match the scene');
});

test('Kiosk API: a screen registers, gets its display and settings, and reads heats without signing in', async () => {
  const screen = new ApiClient(baseUrl);
  // Hosted, only a paired display adds itself as a screen, going by its device's address
  let address = 'tv-2';
  if (hosted()) {
    assert.equal((await screen.get(`api/kiosk/assignment?address=${address}`)).status, 403, 'an unpaired screen is refused');
    const code = /id="dn-pair-code"[^>]*>([A-Z0-9]{6})</.exec(await (await screen.get('pair')).text())![1]!;
    const slug = new URL(baseUrl).pathname.split('/')[1]!;
    const accounts = hostedAccounts();
    const device = await hostedDevices().pair((await raceIdForSlug(slug))!, code, 'display', 'TV 2', await accounts.findOrCreate('kiosk-test@example.com'));
    address = deviceKioskAddress(device!);
  }
  const first = (await (await screen.get(`api/kiosk/assignment?address=${address}`)).json()) as {
    page: string; parameters: Record<string, unknown>; madlib: string;
  };
  assert.equal(first.page, 'kiosks/identify.kiosk', 'a new screen identifies itself');
  assert.ok(first.madlib.length > 0);

  const client = new ApiClient(baseUrl);
  await client.postJson('api/auth/login', { name: 'RaceCoordinator', password: 'doyourbest' });
  await client.postJson('api/kiosks/assign', { address, page: 'kiosks/standings.kiosk' });
  const withParams = (await (await client.postJson('api/kiosks/assign', { address, params: { classid: 1 } })).res.json()) as {
    kiosks: { address: string; page: string; parameters: Record<string, unknown> }[];
    choices: { standings: unknown[]; classes: unknown[] };
  };
  const tv = withParams.kiosks.find((k) => k.address === address);
  assert.equal(tv?.page, 'kiosks/standings.kiosk');
  assert.deepEqual(tv?.parameters, { classid: 1 });
  assert.ok(Array.isArray(withParams.choices.classes));

  const now = (await (await screen.get(`api/kiosk/assignment?address=${address}`)).json()) as { page: string; parameters: unknown };
  assert.equal(now.page, 'kiosks/standings.kiosk');
  assert.deepEqual(now.parameters, { classid: 1 });

  const heat = await screen.get('api/kiosk/heat');
  assert.equal(heat.status, 200);
  const h = (await heat.json()) as { lanes: unknown[]; laneColors: unknown[] };
  assert.ok(Array.isArray(h.lanes) && Array.isArray(h.laneColors));
  assert.equal((await screen.get('api/kiosk/award')).status, 200);
  assert.equal((await screen.get('api/kiosk/check-in')).status, 200);
});

test('Race Console start: only with a timer that can release the gate, and only for race control', async () => {
  const anon = new ApiClient(baseUrl);
  assert.equal((await anon.postJson('api/race/start', {})).res.status, 403);

  const client = new ApiClient(baseUrl);
  await client.postJson('api/auth/login', { name: 'RaceCoordinator', password: 'doyourbest' });
  const before = (await (await client.get('api/race/state')).json()) as { timer: { remoteStart: boolean } };
  assert.equal(before.timer.remoteStart, false);
  const refused = await client.postJson('api/race/start', {});
  assert.equal(refused.res.status, 409);
  assert.equal(((await refused.res.json()) as { error: string }).error, 'no-remote-start');

  // A timer says it has an automatic gate release
  const timer = new ApiClient(baseUrl);
  await timer.postJson('api/auth/login', { name: 'Timer', password: '' });
  const hello = await fetch(new URL('api/actions/timer-message', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: timer.cookieHeader() },
    body: new URLSearchParams({ message: 'HELLO', 'remote-start': 'YES' }),
  });
  assert.equal(hello.status, 200);

  const started = await client.postJson('api/race/start', {});
  assert.equal(started.res.status, 200);
  const state = (await started.res.json()) as { timer: { remoteStart: boolean } };
  assert.equal(state.timer.remoteStart, true);
});

test('Photos API: upload, give to a racer, store an edited version, take away and delete', async () => {
  // A 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const anon = new ApiClient(baseUrl);
  const form = () => {
    const f = new FormData();
    f.append('repo', 'head');
    f.append('photo', new Blob([png], { type: 'image/png' }), 'Kid Photo!.png');
    return f;
  };
  assert.equal((await fetch(new URL('api/photos/upload', baseUrl), { method: 'POST', body: form() })).status, 403);

  const client = new ApiClient(baseUrl);
  await client.postJson('api/auth/login', { name: 'RaceCoordinator', password: 'doyourbest' });
  const send = (path: string, body: FormData) =>
    fetch(new URL(path, baseUrl), { method: 'POST', body, headers: { cookie: client.cookieHeader() } });

  const up = await send('api/photos/upload', form());
  assert.equal(up.status, 200);
  const { name, renders } = (await up.json()) as { name: string; renders: { label: string }[] };
  assert.equal(name, 'Kid Photo_.png', 'unsafe characters replaced');
  assert.ok(renders.some((r) => r.label === '200x200'), 'scaled versions to make');

  const wrongType = new FormData();
  wrongType.append('photo', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt');
  assert.equal((await send('api/photos/upload', wrongType)).status, 415);

  type Library = { racers: { racerid: number; photo: string | null }[]; photos: { name: string; assignedTo: number[] }[] };
  const given = await client.postJson('api/photos/assign', { repo: 'head', racerid: racerId, photo: name });
  assert.equal(given.res.status, 200);
  let lib = (await given.res.json()) as Library;
  assert.equal(lib.racers.find((r) => r.racerid === racerId)?.photo, name);
  assert.deepEqual(lib.photos.find((p) => p.name === name)?.assignedTo, [racerId]);
  assert.equal((await client.postJson('api/photos/assign', { repo: 'head', racerid: racerId, photo: '../etc' })).res.status, 400);

  const edit = new FormData();
  edit.append('repo', 'head');
  edit.append('name', name);
  edit.append('render', 'cropped');
  edit.append('image', new Blob([png], { type: 'image/png' }), name);
  const edited = await send('api/photos/edit', edit);
  assert.equal(edited.status, 200);
  const photoRow = (await (await client.get('api/photos?repo=head')).json()) as Library;
  assert.equal(photoRow.racers.find((r) => r.racerid === racerId)?.photo, name, 'still theirs, now the cropped version');

  const away = await client.postJson('api/photos/assign', { repo: 'head', racerid: racerId, photo: null });
  lib = (await away.res.json()) as Library;
  assert.equal(lib.racers.find((r) => r.racerid === racerId)?.photo, null);

  const gone = await client.postJson('api/photos/delete', { repo: 'head', photo: name });
  lib = (await gone.res.json()) as Library;
  assert.equal(lib.photos.some((p) => p.name === name), false);
});

test('Actions API: runs race actions and queries as JSON, with their permissions', async () => {
  const client = new ApiClient(baseUrl);
  const refused = await client.postJson('api/actions/class.add', { name: 'Refused' });
  assert.equal(refused.res.status, 403);
  assert.equal(((await refused.res.json()) as { ok: boolean }).ok, false);

  await client.postJson('api/auth/login', { name: 'RaceCoordinator', password: 'doyourbest' });
  const added = await client.postJson('api/actions/class.add', { name: 'Actions API Group' });
  assert.equal(added.res.status, 200);
  assert.equal(((await added.res.json()) as { ok: boolean }).ok, true);

  const listed = await client.get('api/queries/class.list');
  const classes = ((await listed.json()) as { ok: boolean; classes: { name: string }[] }).classes;
  assert.ok(classes.some((c) => c.name === 'Actions API Group'));

  const unknown = await client.postJson('api/actions/no.such.thing', {});
  assert.equal(unknown.res.status, 404);
  const bad = await fetch(new URL('api/actions/class.add', baseUrl), {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: client.cookieHeader() }, body: '[1]',
  });
  assert.equal(bad.status, 400);
  assert.equal((await client.get('api/actions/class.add')).status, 405);

  // Arrays become PHP-style key[] fields
  const order = await client.postJson('api/actions/playlist.order', {});
  assert.equal(order.res.status, 200);

  for (const page of ['vote', 'playlist', 'scenes']) {
    assert.equal((await client.get(page)).status, 200, page);
  }
  assert.equal((await client.get('api/playlist')).status, 200);
});
