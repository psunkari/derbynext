import { after, before, test } from 'node:test';
import { racePathFor } from './race-base.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { AppContext, sqlitePath } from '../src/app-context.ts';
import { raceDb } from '../src/db/race-db.ts';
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

let workDir = '';
let server: http.Server;
let changes: ChangeFeed;
let baseUrl = '';
let browser: Browser;
let context: BrowserContext;
let page: Page;
const pageErrors: string[] = [];

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'derbynext-modern-ui-'));
  const configDir = join(workDir, 'config');
  const dataDir = join(workDir, 'data');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const race = ensureRace({ configDir, dataDir });

  const racePath = race.created ? await racePathFor(race.database) : "/";
  assert.equal(race.created, true);

  const websiteDir = fileURLToPath(new URL('../../../website', import.meta.url));
  const staticFiles = diskFiles(websiteDir);
  setWebsiteFiles(staticFiles);

  const store = sessionStoreFor(join(configDir, 'sessions.sqlite'));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const readEnvironment = () => readInstallation({ cwd: websiteDir, configDir, dataDir, timezone });
  const app = new AppContext(store, readEnvironment);
  const registry = buildRegistry({ app, log: () => {} });
  const pages = { pages: buildPages(), env: app.pageEnvironment() };

  changes = new ChangeFeed();
  changes.setStateProvider(async () => {
    const env = readEnvironment();
    const resolved = sqlitePath(env.connection);
    if (!env.configured || !resolved) return null;
    const db = await raceDb(resolved);
    return await getLiveRaceState(db, await Settings.load(db));
  });

  ({ server } = createServer({
    app,
    changes,
    staticFiles,
    pages,
    registry,
    dbPath: race.database,
    log: () => {},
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
});

after(async () => {
  if (browser) await browser.close();
  if (changes) changes.close();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('end-to-end Playwright flow across modern DerbyNext UI', async () => {
  // 1. Home & Login via UI
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-sse-pill');
  await page.click('a[href="login"]');
  await page.waitForSelector('#dn-login-form');

  await page.selectOption('#dn-login-role', 'RaceCoordinator');
  await page.fill('#dn-login-password', 'doyourbest');
  await Promise.all([
    page.waitForURL(baseUrl),
    page.click('#dn-login-form button[type="submit"]'),
  ]);

  // Verify coordinator links are now visible in the shell
  await page.waitForSelector('a[href="coordinator"]');
  await page.waitForSelector('a[href="checkin"]');
  await page.waitForSelector('a[href="settings"]');

  // 2. Seed 4 racers with racer.import (keeps Partitions/Classes/Ranks/Roster consistent)
  for (const r of [
    { firstname: 'Alice', lastname: 'Anderson', carnumber: '101', carname: 'Comet', partition: 'Lions' },
    { firstname: 'Bob', lastname: 'Baker', carnumber: '102', carname: 'Bolt', partition: 'Lions' },
    { firstname: 'Carol', lastname: 'Clark', carnumber: '103', carname: 'Flash', partition: 'Lions' },
    { firstname: 'Dave', lastname: 'Davis', carnumber: '104', carname: 'Rocket', partition: 'Lions' },
  ]) {
    const res = await page.evaluate(async (params) => {
      const resp = await fetch('api/actions/racer.import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      return resp.json() as Promise<{ ok: boolean }>;
    }, r);
    assert.equal(res.ok, true);
  }

  // 3. Check-In UI: check in all 4 racers via button clicks
  await page.goto(new URL('checkin', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('.dn-checkin-table .dn-checkin-pass');
  for (let i = 0; i < 4; i++) {
    const btn = page.locator('.dn-checkin-table .dn-checkin-pass', { hasText: 'Check In' }).first();
    await btn.click();
    await page.waitForTimeout(100);
  }
  await page.waitForFunction(() => document.querySelector('.dn-checkin-progress')?.textContent?.includes('4 of 4'));

  // Test search filter
  await page.fill('#dn-checkin-root input[type="search"]', 'Anderson');
  const visibleRows = await page.locator('.dn-checkin-table tbody tr').count();
  assert.equal(visibleRows, 1);

  // 4. Settings UI: set 4 lanes on Track card
  await page.goto(new URL('settings', baseUrl).toString(), { waitUntil: 'networkidle' });
  const lanesInput = page.locator('#dn-settings-more label', { hasText: 'Lanes on the track' }).locator('input');
  await lanesInput.waitFor();
  await lanesInput.fill('4');
  await lanesInput.dispatchEvent('change');
  await page.waitForSelector('.dn-toast');

  // 5. Race Console UI: schedule Round 1, start racing, enter Heat 1 results
  await page.goto(new URL('coordinator', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.locator('#dn-coord-rounds-manager button', { hasText: 'Schedule' }).first().click();
  await page.locator('dialog button', { hasText: 'Make Schedule' }).click();
  await page.locator('#dn-coord-rounds-manager button', { hasText: 'Race' }).first().click();
  await page.waitForFunction(
    () => document.getElementById('dn-coord-heat-title')?.textContent?.includes('Heat 1 of 4'),
  );
  await page.waitForFunction(
    () => document.getElementById('dn-coord-racing-btn')?.textContent === 'Pause Racing',
  );

  await page.click('#dn-coord-manual-btn');
  await page.waitForSelector('#dn-coord-manual-inputs input');
  const inputs = page.locator('#dn-coord-manual-inputs input');
  await inputs.nth(0).fill('3.100');
  await inputs.nth(1).fill('3.200');
  await inputs.nth(2).fill('3.300');
  await inputs.nth(3).fill('3.400');
  await page.click('#dn-coord-manual-save');

  await page.waitForFunction(
    () => document.getElementById('dn-coord-heat-title')?.textContent?.includes('Heat 2 of 4'),
  );

  // 6. On Deck UI
  await page.goto(new URL('ondeck', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => document.getElementById('dn-ondeck-next')?.textContent?.includes('Heat 3'),
  );

  // 7. Now Racing kiosk display (and the /kiosk screen showing it by assignment)
  await page.goto(new URL('kiosk/now-racing', baseUrl).toString(), { waitUntil: 'load' });
  const theme = await page.getAttribute('html', 'data-theme');
  assert.equal(theme, 'dark');
  try {
    await page.waitForFunction(
      () => document.querySelector('.dk-now-racing .dk-banner-title')?.textContent?.includes('Heat 2 of 4'),
      undefined,
      { timeout: 5000 },
    );
  } catch (err) {
    const actualTitle = await page.textContent('.dk-banner-title').catch(() => null);
    throw new Error(`Kiosk title was ${JSON.stringify(actualTitle)}; pageErrors=${JSON.stringify(pageErrors)}: ${(err as Error).message}`);
  }
  assert.equal(await page.locator('.dk-now-racing .dk-lane').count(), 4);

  // A screen opened at /kiosk gets an address, shows identify, then what it's assigned
  await page.goto(new URL('kiosk', baseUrl).toString(), { waitUntil: 'load' });
  const kioskAddress = new URL(page.url()).searchParams.get('address');
  assert.ok(kioskAddress, 'expected /kiosk to give the screen an address');
  await page.waitForFunction(() => document.getElementById('dn-kiosk-app')?.dataset['showing'] === 'kiosks/identify.kiosk');
  const assigned = await page.evaluate(async (address) => {
    const res = await fetch('api/kiosks/assign', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address, page: 'kiosks/ondeck.kiosk' }),
    });
    return res.status;
  }, kioskAddress);
  assert.equal(assigned, 200);
  await page.waitForFunction(() => document.getElementById('dn-kiosk-app')?.dataset['showing'] === 'kiosks/ondeck.kiosk',
    undefined, { timeout: 8000 });
  await page.waitForSelector('.dk-ondeck .dk-heat.dk-current');

  // 8. Finish remaining heats (2..4) and verify Standings UI
  for (let h = 2; h <= 4; h++) {
    const res = await page.evaluate(async () => {
      const resp = await fetch('api/race/results', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          lanes: [
            { lane: 1, time: '3.100' },
            { lane: 2, time: '3.200' },
            { lane: 3, time: '3.300' },
            { lane: 4, time: '3.400' },
          ],
        }),
      });
      return resp.status;
    });
    assert.equal(res, 200);
  }

  await page.goto(new URL('standings', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-standings-body tr:nth-child(4)');
  const standingRows = await page.locator('#dn-standings-body tr').count();
  assert.ok(standingRows >= 4, 'expected 4 racers in standings table');

  // 9. Slice 4: Kiosk Dashboard, Retrospective, and Present Awards
  await page.goto(new URL('kiosk-dashboard', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-kiosks-root');

  await page.goto(new URL('history', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-history-lanes tr');
  const laneBiasRows = await page.locator('#dn-history-lanes tr').count();
  assert.equal(laneBiasRows, 4);

  await page.goto(new URL('awards', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-awards-list button');
  await page.locator('#dn-awards-list button', { hasText: 'Present' }).first().click();
  await page.waitForFunction(() => !(document.getElementById('dn-awards-reveal-btn') as HTMLButtonElement | null)?.disabled);
  await page.click('#dn-awards-reveal-btn');
  await page.waitForSelector('.dn-toast');

  // 10. Slice 5: Remaining modern pages
  await page.goto(new URL('setup', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-setup-root');

  await page.goto(new URL('photos?repo=head', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-photos-grid > div');

  await page.goto(new URL('judging', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-judging-root');

  await page.goto(new URL('racer-results', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-rr-list > div');

  await page.goto(new URL('export', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-export-sheets button');

  await page.goto(new URL('print', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-print-doc');

  await page.goto(new URL('about', baseUrl).toString(), { waitUntil: 'networkidle' });
  await page.waitForSelector('#dn-about-root');

  assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
});
