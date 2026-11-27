// Loads every page Node renders in headless Chromium, logged in as the race
// coordinator, and fails on any script error or failed request.
//
//   node scripts/browser-check.ts [base-url] [role] [password]
//
// Needs playwright-core (a devDependency) and a Chromium it can find (set
// CHROME to its path otherwise). Point it at a running server with a race
// database. Set REQUIRE_ADAPTER to fail when
// js/adapter.js is missing.

import { existsSync } from 'node:fs';

const base = process.argv[2] ?? 'http://127.0.0.1:8000/';
const role = process.argv[3] ?? 'RaceCoordinator';
const password = process.argv[4] ?? 'doyourbest';

const { chromium } = (await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core')) as typeof import('playwright-core');
const executablePath = process.env.CHROME
  || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const page = await (await browser.newContext()).newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
// Failed requests are reported by URL (below); Chromium's console line for
// them doesn't say which.
page.on('console', (m) => {
  if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(`${page.url()}: ${m.text()}`);
});
// Answers, not errors: Timer Test asks for the timer's log, which a race has
// only once the timer software sends one; adapter.js comes from the
// webrtc-adapter package, which a development checkout may not have.
const expected = (url: string, status: number) =>
  (status === 409 && url.includes('/api/queries/timer.log'))
  || (status === 404 && url.endsWith('/js/adapter.js') && process.env.REQUIRE_ADAPTER === undefined);
page.on('response', (r) => {
  if (r.status() >= 400 && r.url() !== page.url() && !expected(r.url(), r.status())) {
    errors.push(`${page.url()}: ${r.status()} for ${r.url()}`);
  }
});

await page.goto(new URL('login', base).href);
await page.evaluate(([name, pw]) => fetch('api/auth/login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name, password: pw }),
}), [role, password]);

const kiosks = ['now-racing', 'identify', 'welcome', 'flag', 'derbynext',
  'award-presentations', 'ondeck', 'results-by-racer', 'standings', 'please-check-in', 'qrcode', 'gallery'];
const pages = ['', 'about', 'awards', 'awards-editor', 'camera', 'checkin', 'coordinator', 'export', 'family-signup', 'finish',
  'history', 'import', 'plan', 'practice',
  'judging', 'kiosk-dashboard', 'login', 'mcheckin', 'ondeck', 'photos', 'playlist', 'print', 'racer-results',
  'racing-groups', 'replay', 'sample-roster', 'scenes', 'settings', 'setup', 'standings', 'timer',
  'timer-test', 'vote'];
const targets = [...pages, ...kiosks.map((k) => `kiosk?page=kiosks/${k}.kiosk`)];
let failed = false;
for (const target of targets) {
  const before = errors.length;
  const res = await page.goto(new URL(target, base).href, { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  const ok = res !== null && res.status() < 400 && errors.length === before;
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${target} (${res?.status()}, ${res?.headers()['x-derbynext-route']})`);
}
if (errors.length) console.log(errors.join('\n'));
await browser.close();
process.exit(failed ? 1 : 0);
