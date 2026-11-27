import { test, before, after } from 'node:test';
import { racePathFor } from './race-base.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { AppContext } from '../src/app-context.ts';
import { diskFiles, setWebsiteFiles } from '../src/http/static-files.ts';
import { ChangeFeed } from '../src/live/change-feed.ts';
import { buildPages } from '../src/pages/index.ts';
import { buildRegistry } from '../src/routes/index.ts';
import { createServer } from '../src/server.ts';
import { sessionStoreFor } from '../src/session/store.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';
import { loadPdfkit } from '../src/printables/pdfkit-surface.ts';

interface OutcomeJson {
  ok: boolean;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

class CookieClient {
  private cookies = new Map<string, string>();
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private storeCookies(res: Response): void {
    const headers = res.headers as unknown as { getSetCookie?: () => string[] };
    const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const first = raw.split(';', 1)[0];
      const eqIdx = first.indexOf('=');
      if (eqIdx > 0) this.cookies.set(first.slice(0, eqIdx), first.slice(eqIdx + 1));
    }
  }

  async postForm(path: string, params: Record<string, string>): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    const res = await fetch(new URL(path, this.baseUrl), {
      method: 'POST',
      headers,
      body: new URLSearchParams(params).toString(),
    });
    this.storeCookies(res);
    return res;
  }

  async postAction(params: Record<string, string>): Promise<OutcomeJson> {
    const res = await this.postForm(`api/actions/${params.action}`, params);
    assert.equal(res.status, 200, `POST action=${params.action} returned ${res.status}`);
    return (await res.json()) as OutcomeJson;
  }

  async getJson(path: string): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    const res = await fetch(new URL(path, this.baseUrl), { headers });
    this.storeCookies(res);
    assert.equal(res.status, 200, `GET ${path} returned ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }
}

let workDir = '';
let server: http.Server;
let changes: ChangeFeed;
let baseUrl = '';
let browser: Browser;
let context: BrowserContext;
let page: Page;
const pageErrors: string[] = [];

async function visitAndCheck(path: string): Promise<void> {
  const beforeCount = pageErrors.length;
  const res = await page.goto(new URL(path, baseUrl).href, { waitUntil: 'load' });
  assert.ok(res !== null, `Expected response for ${path}`);
  assert.ok(res.status() < 400, `Expected <400 for ${path}, got ${res.status()}`);
  await page.waitForTimeout(400);
  assert.equal(
    pageErrors.length,
    beforeCount,
    `Browser errors on ${path}: ${pageErrors.slice(beforeCount).join('; ')}`,
  );
}

async function browserPostAction(params: Record<string, string>): Promise<OutcomeJson> {
  const result = await page.evaluate(async (p) => {
    const res = await fetch(`api/actions/${p.action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(p).toString(),
    });
    return { status: res.status, json: await res.json() };
  }, params);
  assert.equal(result.status, 200, `Browser POST action=${params.action} returned ${result.status}`);
  return result.json as OutcomeJson;
}

async function browserGetJson(path: string): Promise<Record<string, unknown>> {
  const result = await page.evaluate(async (p) => {
    const res = await fetch(p);
    return { status: res.status, json: await res.json() };
  }, path);
  assert.equal(result.status, 200, `Browser GET ${path} returned ${result.status}`);
  return result.json as Record<string, unknown>;
}

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'derbynext-race-flow-'));
  const configDir = join(workDir, 'config');
  const dataDir = join(workDir, 'data');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const race = ensureRace({ configDir, dataDir });

  const racePath = race.created ? await racePathFor(race.database) : "/";
  assert.equal(race.created, true, 'Expected ensureRace to create a fresh race database');

  const websiteDir = fileURLToPath(new URL('../../../website', import.meta.url));
  const staticFiles = diskFiles(websiteDir);
  setWebsiteFiles(staticFiles);

  const store = sessionStoreFor(join(configDir, 'sessions.sqlite'));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const readEnvironment = () => readInstallation({ cwd: websiteDir, configDir, dataDir, timezone });
  const app = new AppContext(store, readEnvironment);
  const registry = buildRegistry({ app });
  const pages = { pages: buildPages(), env: app.pageEnvironment() };
  changes = new ChangeFeed();

  ({ server } = createServer({
    app,
    changes,
    staticFiles,
    pages,
    registry,
    dbPath: race.database,
  }));

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}${racePath}`;

  const { chromium } = (await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core')) as typeof import('playwright-core');
  const executablePath = process.env.CHROME
    || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));
  browser = await chromium.launch(executablePath ? { executablePath } : {});
  context = await browser.newContext();
  page = await context.newPage();
  page.on('pageerror', (err) => pageErrors.push(`pageerror ${page.url()}: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(`console.error ${page.url()}: ${msg.text()}`);
  });
  page.on('dialog', (dialog) => void dialog.accept());
});

after(async () => {
  if (browser) await browser.close();
  if (changes) changes.close();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('end-to-end stateful race flow without PHP', async () => {
  // 1. Setup: login as RaceCoordinator, verify setup page, configure 4 lanes
  await visitAndCheck('login');
  const loginRes = await browserPostAction({
    action: 'role.login',
    name: 'RaceCoordinator',
    password: 'doyourbest',
  });
  assert.equal(loginRes.ok, true, 'Coordinator login should succeed');

  await visitAndCheck('setup');
  const laneSettings = await browserPostAction({
    action: 'settings.write',
    'unused-lane-mask': '0',
    'n-lanes': '4',
  });
  assert.equal(laneSettings.ok, true, 'Lane configuration should succeed');

  // 2. Check-in: import 4 racers into "Lions" partition and check them all in
  const racers = [
    { firstname: 'Alice', lastname: 'Anderson', carnumber: '101', carname: 'Comet', partition: 'Lions' },
    { firstname: 'Bob', lastname: 'Baker', carnumber: '102', carname: 'Bolt', partition: 'Lions' },
    { firstname: 'Carol', lastname: 'Clark', carnumber: '103', carname: 'Flash', partition: 'Lions' },
    { firstname: 'Dave', lastname: 'Davis', carnumber: '104', carname: 'Rocket', partition: 'Lions' },
  ];
  const racerIds: number[] = [];
  for (const r of racers) {
    const imported = await browserPostAction({ action: 'racer.import', ...r });
    assert.equal(imported.ok, true, `Import ${r.carnumber} should succeed`);
    const racerid = Number(imported.racerid);
    assert.ok(racerid > 0, 'Expected positive racerid');
    racerIds.push(racerid);

    const passed = await browserPostAction({ action: 'racer.pass', racer: String(racerid), value: '1' });
    assert.equal(passed.ok, true, `Check-in racer ${racerid} should succeed`);
  }

  await visitAndCheck('checkin');
  await page.waitForSelector('text=Anderson');
  const checkinText = await page.textContent('body');
  assert.ok(checkinText?.includes('Anderson'), 'Check-In should show the imported racer');
  assert.ok(checkinText?.includes('101'), 'Check-In should show car number 101');

  // 3. Schedule: generate schedule for roundid=1
  const scheduled = await browserPostAction({ action: 'schedule.generate', roundid: '1' });
  assert.equal(scheduled.ok, true, 'schedule.generate should succeed');

  const coordPoll = await browserGetJson('api/queries/poll.coordinator') as {
    rounds: Array<{ roundid: number; class: string; heats_scheduled: number }>;
  };
  assert.ok(
    coordPoll.rounds.some((r) => r.roundid === 1 && r.heats_scheduled === 4),
    'Expected 4 scheduled heats for round 1',
  );

  await visitAndCheck('coordinator');

  // 4. Heats: select round 1 for racing and run all heats via timer-message
  const selected = await browserPostAction({
    action: 'heat.select',
    roundid: '1',
    now_racing: '1',
  });
  assert.equal(selected.ok, true, 'heat.select should succeed');

  // Now Racing's Up Next: the round's next heat, lane by lane
  type Heat = { heat: number; lanes: { lane: number }[]; next: { heat: number; lanes: { lane: number; carNumber: unknown; name: string }[] } | null };
  const first = await browserGetJson('api/kiosk/heat') as Heat;
  assert.equal(first.heat, 1);
  assert.equal(first.next?.heat, 2, 'Up Next should be heat 2');
  assert.equal(first.next?.lanes.length, 4);
  assert.ok(first.next?.lanes.every((l) => l.name !== '' && l.carNumber !== null));

  const timerClient = new CookieClient(baseUrl);
  const timerLogin = await timerClient.postAction({
    action: 'role.login',
    name: 'Timer',
    password: '',
  });
  assert.equal(timerLogin.ok, true, 'Timer login should succeed');

  const helloReply = await (await timerClient.postForm('api/actions/timer-message', {
    action: 'timer-message',
    message: 'HELLO',
  })).json() as { ok: boolean };
  assert.equal(helloReply.ok, true, 'Timer HELLO should succeed');

  const idReply = await (await timerClient.postForm('api/actions/timer-message', {
    action: 'timer-message',
    message: 'IDENTIFIED',
    lane_count: '4',
  })).json() as { ok: boolean };
  assert.equal(idReply.ok, true, 'Timer IDENTIFIED should succeed');

  // Deterministic lane times keyed by carnumber so 101 < 102 < 103 < 104
  const carBaseTime: Record<number, number> = { 101: 3.1, 102: 3.3, 103: 3.5, 104: 3.7 };
  let heatsRun = 0;
  for (let step = 0; step < 10; step++) {
    const poll = await browserGetJson('api/queries/poll.coordinator') as {
      'current-heat': { now_racing: boolean; roundid: number; heat: number };
      racers: Array<{ lane: number; carnumber: number }>;
    };
    if (!poll['current-heat']?.now_racing) break;

    const startedReply = await (await timerClient.postForm('api/actions/timer-message', {
      action: 'timer-message',
      message: 'STARTED',
    })).json() as { ok: boolean };
    assert.equal(startedReply.ok, true, `Heat ${heatsRun + 1} STARTED should succeed`);

    const finishedParams: Record<string, string> = {
      action: 'timer-message',
      message: 'FINISHED',
    };
    for (const r of poll.racers) {
      const t = (carBaseTime[r.carnumber] ?? 3.9) + step * 0.01;
      finishedParams[`lane${r.lane}`] = t.toFixed(4);
    }
    const finishedReply = await (await timerClient.postForm('api/actions/timer-message', finishedParams)).json() as { ok: boolean };
    assert.equal(finishedReply.ok, true, `Heat ${heatsRun + 1} FINISHED should succeed`);
    heatsRun++;
  }
  assert.equal(heatsRun, 4, '4-car 4-lane round should run 4 heats');
  const last = await browserGetJson('api/kiosk/heat?roundid=1&heat=4') as Heat;
  assert.equal(last.next, null, 'nothing is up next after the last heat');

  await visitAndCheck('ondeck');
  await visitAndCheck('racer-results');

  // 5. Standings: the standings page reflects recorded heat results
  await visitAndCheck('standings');
  await page.waitForSelector('text=Anderson');
  const standingsText = await page.textContent('body');
  assert.ok(standingsText?.includes('Alice Anderson'), 'Standings should include Alice Anderson');
  assert.ok(standingsText?.includes('3.1'), 'Standings should include the recorded time');

  // 6. Awards: create/assign award and verify Present Awards + award.present
  const awardCreated = await browserPostAction({
    action: 'award.edit',
    awardid: 'new',
    awardtypeid: '1',
    name: 'Best Design',
    class_and_rank: '0,0',
  });
  assert.equal(awardCreated.ok, true, 'award.edit should succeed');

  const awardWinner = await browserPostAction({
    action: 'award.winner',
    awardid: '1',
    racerid: String(racerIds[0]),
  });
  assert.equal(awardWinner.ok, true, 'award.winner should succeed');

  // Open award presentation kiosk in a second tab so Present Awards sees an active kiosk
  const kioskPage = await context.newPage();
  kioskPage.on('pageerror', (err) => pageErrors.push(`pageerror ${kioskPage.url()}: ${err.message}`));
  kioskPage.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(`console.error ${kioskPage.url()}: ${msg.text()}`);
  });
  const kioskRes = await kioskPage.goto(new URL('kiosk?page=kiosks/award-presentations.kiosk', baseUrl).href, {
    waitUntil: 'load',
  });
  assert.ok(kioskRes !== null && kioskRes.status() < 400, 'Award presentation kiosk should load');
  await kioskPage.waitForTimeout(400);

  await visitAndCheck('awards');
  await page.waitForSelector('text=Best Design');
  const awardsText = await page.textContent('body');
  assert.ok(awardsText?.includes('Best Design'), 'Present Awards should list Best Design');

  const presented = await browserPostAction({
    action: 'award.present',
    key: 'award-1',
    reveal: '1',
  });
  assert.equal(presented.ok, true, 'award.present should succeed');
  const currentAward = await browserGetJson('api/queries/award.current') as {
    current: { key: string; reveal: boolean; awardname: string };
  };
  assert.equal(currentAward.current.key, 'award-1');
  assert.equal(currentAward.current.reveal, true);
  assert.equal(currentAward.current.awardname, 'Best Design');
  await kioskPage.close();

  // 7. Printables: the /print page opens /render-document/<kind>/<Class>
  // with the chosen racers and options, which makes a PDF (with PDFKit).
  // (Not networkidle: the page keeps a live-updates stream open.)
  // A page of its own: leaving the awards page can raise a leave-page dialog.
  const printPage = await context.newPage();
  printPage.on('pageerror', (err) => pageErrors.push(`pageerror ${printPage.url()}: ${err.message}`));
  await printPage.goto(new URL('print', baseUrl).toString(), { waitUntil: 'load' });
  await printPage.waitForSelector('#dn-print-doc');
  await printPage.selectOption('#dn-print-doc', 'CarTagsDocument');
  // The address comes from the request: a popup that receives a PDF may be
  // treated as a download and never show an address of its own
  const [request] = await Promise.all([
    context.waitForEvent('request', (r) => r.url().includes('render-document/')),
    printPage.click('#dn-print-open'),
  ]);
  const printUrl = new URL(request.url());
  for (const p of context.pages()) if (p !== page && p !== printPage) await p.close().catch(() => {});
  assert.equal(printUrl.pathname, new URL('render-document/racer/CarTagsDocument', baseUrl).pathname);
  assert.ok(printUrl.searchParams.get('ids'), 'the selected racers should be passed as ids');
  assert.doesNotThrow(() => JSON.parse(printUrl.searchParams.get('options') ?? ''), 'options should be JSON');

  if (await loadPdfkit()) {
    const pdfResult = await printPage.evaluate(async (url) => {
      const res = await fetch(url);
      const buf = new Uint8Array(await res.arrayBuffer());
      return {
        status: res.status,
        contentType: res.headers.get('content-type') ?? '',
        header: String.fromCharCode(...buf.slice(0, 5)),
        length: buf.byteLength,
      };
    }, printUrl.pathname + printUrl.search);
    assert.equal(pdfResult.status, 200, 'render-document should return 200');
    assert.match(pdfResult.contentType, /application\/pdf/, 'Printable should have application/pdf content-type');
    assert.equal(pdfResult.header, '%PDF-', 'Printable should start with %PDF-');
    assert.ok(pdfResult.length > 500, `Printable PDF should be non-empty (got ${pdfResult.length} bytes)`);
  }

  assert.deepEqual(pageErrors, [], `Expected zero browser errors, got: ${pageErrors.join('\n')}`);
});
