// The browser timer page (/timer) racing a round, as it would on a laptop
// by the track talking to a hosted DerbyNext: a fresh DerbyNext, a round
// of 8 racers on 4 lanes, and /timer in Chromium with the fake FastTrack
// timer as its serial port (a stand-in for navigator.serial, run by this
// script). Along the way the connection to DerbyNext is cut for a while
// (results must wait and then arrive) and the timer is unplugged (the page
// must say so and find it again).
//
//   node scripts/browser-timer-check.mjs
//
// Needs playwright-core and a Chromium (CHROME=path, as race-day.mjs).
// Exits non-zero if any step fails.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 8011);
const B = `http://localhost:${PORT}`;
const node = [process.execPath, '--disable-warning=ExperimentalWarning'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a fresh DerbyNext ----
const data = mkdtempSync(join(tmpdir(), 'derbynext-browser-timer-'));
const server = spawn(node[0], [...node.slice(1), join(root, 'apps/server/src/main.ts')], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DERBYNEXT_DATA_DIR: data, DERBYNEXT_CONFIG_DIR: join(data, 'config'),
    DERBYNEXT_FIRST_RUN: '1', DERBYNEXT_TIMER_COMMAND: '' },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const fakes = new Map();
const cleanUp = () => {
  server.kill();
  for (const f of fakes.values()) f.kill();
  rmSync(data, { recursive: true, force: true });
};
process.on('exit', cleanUp);
for (let i = 0; ; ++i) {
  if (await fetch(`${B}/_derbynext/health`).then((r) => r.ok).catch(() => false)) break;
  if (i > 100) throw new Error('DerbyNext did not start');
  await sleep(100);
}

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
const executablePath = process.env.CHROME || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));
const browser = await chromium.launch(executablePath ? { executablePath } : {});
const page = await browser.newPage();
const problems = [];
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('dialog', (d) => d.accept());

// ---- the fake timer as the page's serial port ----
// Each open runs a fresh fake (as the server's test command port does); what
// the page writes goes to it a line at a time.
let nextId = 1;
let current = null;
await page.exposeBinding('__fakeOpen', async () => {
  const id = nextId++;
  const fake = spawn(node[0], [...node.slice(1), join(root, 'timer/testing/fake-fasttrack-q.ts'),
    '--lanes', '4', '--start-delay', '1', '--reset-delay', '1', '--speed', '2', '--seed', '11'], { stdio: ['pipe', 'pipe', 'ignore'] });
  fakes.set(id, fake);
  current = id;
  fake.stdout.setEncoding('latin1');
  fake.stdout.on('data', (chunk) => {
    void page.evaluate(([i, s]) => window.__fakeData(i, s), [id, chunk]).catch(() => {});
  });
  return id;
});
await page.exposeBinding('__fakeWrite', async (_src, id, text) => { fakes.get(id)?.stdin.write(`${text}\r\n`, 'latin1'); });
await page.exposeBinding('__fakeClose', async (_src, id) => {
  fakes.get(id)?.kill();
  fakes.delete(id);
});
await page.addInitScript(() => {
  const controllers = new Map();
  window.__fakeData = (id, s) => controllers.get(id)?.enqueue(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  class FakePort {
    readable = null;
    writable = null;
    id = 0;
    getInfo() { return { usbVendorId: 0x0403, usbProductId: 0x6001 }; }
    async open() {
      if (this.readable) throw new DOMException('The port is already open.', 'InvalidStateError');
      const id = this.id = await window.__fakeOpen();
      this.readable = new ReadableStream({ start: (c) => { controllers.set(id, c); } });
      this.writable = new WritableStream({ write: (chunk) => window.__fakeWrite(id, String.fromCharCode(...chunk)) });
    }
    async close() {
      try { controllers.get(this.id)?.close(); } catch { /* already */ }
      controllers.delete(this.id);
      this.readable = this.writable = null;
      await window.__fakeClose(this.id);
    }
    /** As if the cable were pulled */
    unplug() {
      controllers.get(this.id)?.error(new DOMException('The device has been lost.', 'NetworkError'));
      controllers.delete(this.id);
      this.readable = this.writable = null;
      void window.__fakeClose(this.id);
    }
  }
  const port = new FakePort();
  const serial = new EventTarget();
  serial.getPorts = async () => [port];
  serial.requestPort = async () => port;
  window.__fakePort = port;
  Object.defineProperty(navigator, 'serial', { value: serial });
});

const results = [];
async function step(name, fn) {
  try {
    const note = await fn();
    results.push(true);
    console.log(`PASS ${name}${note ? ` — ${note}` : ''}`);
  } catch (err) {
    results.push(false);
    console.log(`FAIL ${name}: ${err.message}`);
  }
}
const expect = (ok, why) => { if (!ok) throw new Error(why); };
const call = (name, fields) => page.evaluate(async ([n, f]) => {
  const r = await fetch(`/api/actions/${n}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f) });
  return r.json();
}, [name, fields]);
const raceState = () => page.evaluate(() => fetch('/api/race/state').then((r) => r.json()));
const heatsRun = async () => (await raceState()).rounds?.[0]?.heatsRun ?? 0;
async function waitFor(what, test, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await test();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const text = (id) => page.locator(`#dn-timer-${id}`).innerText();
const statusText = async () => `${await text('status')}\n${await text('connection')}\n${await text('racing')}`;
const connected = async () => /^FastTrack K- or Q-series on USB 0403:6001/.test(await text('status'));

await step('Sign in and set up a round: 8 racers, 4 lanes', async () => {
  await page.goto(`${B}/login`);
  await page.selectOption('#dn-login-role', 'RaceCoordinator');
  await page.fill('#dn-login-password', 'doyourbest');
  await Promise.all([page.waitForNavigation(), page.click('#dn-login-form button[type=submit]')]);
  expect((await call('settings.write', { 'n-lanes': 4 })).ok, 'lanes');
  for (let i = 1; i <= 8; ++i) {
    const r = await call('racer.import', { firstname: `Racer${i}`, lastname: 'Test', partition: 'Lions', carnumber: 100 + i });
    expect(r.ok, `racer ${i}: ${r.message}`);
  }
  for (let i = 1; i <= 8; ++i) expect((await call('racer.pass', { racer: i, value: 1 })).ok, `check in ${i}`);
  expect((await call('schedule.generate', { roundid: 1 })).ok, 'schedule');
  const state = await raceState();
  return `${state.rounds[0].heatsScheduled} heats scheduled`;
});

await step('/timer finds the fake FastTrack on its own (a port this site was given before)', async () => {
  await page.goto(`${B}/timer`);
  await waitFor('the timer', connected, 20000);
  const state = await raceState();
  return `${(await text('status')).split('\n')[0]}; DerbyNext's timer state ${state.timer.state}`;
});

await step('Start racing: the page stages heats and DerbyNext gets results', async () => {
  expect((await call('heat.select', { now_racing: 1, roundid: 1, heat: 1 })).ok, 'start racing');
  await waitFor('two heats', async () => (await heatsRun()) >= 2, 60000);
  const text = await statusText();
  expect(/Lions.*heat \d/.test(text), `no staged heat shown: ${text}`);
  expect(text.includes('Last result'), 'no last result shown');
  return `${await heatsRun()} heats run`;
});

await step('Cut the connection to DerbyNext: racing goes on, results wait (even through a reload)', async () => {
  const before = await heatsRun();
  await page.route('**/api/actions/timer-message', (r) => r.abort('internetdisconnected'));
  await waitFor("the page to say it can't reach DerbyNext", async () => (await statusText()).includes("Can't reach DerbyNext"), 10000);
  await waitFor('a result waiting', async () => /message(s)? waiting to be sent/.test(await statusText()), 30000);
  const waiting = (await statusText()).match(/(\d+) messages? waiting/)?.[1];
  const during = await heatsRun();
  expect(during === before, `DerbyNext got results while cut off (${before} -> ${during})`);
  const kept = await page.evaluate(() => localStorage.getItem('derbynext-timer-outbox'));
  expect(kept && kept.includes('FINISHED'), 'results not kept in the browser');
  // The page reloads (or the laptop restarts the browser) before it's back
  await page.reload();
  await waitFor('the kept results', async () => /still to send/.test(await text('messages')), 10000);
  expect((await heatsRun()) === before, 'results arrived while cut off');
  await page.unroute('**/api/actions/timer-message');
  await waitFor('the waiting result to arrive', async () => (await heatsRun()) > before, 20000);
  await waitFor('nothing waiting', async () => !/waiting to be sent/.test(await statusText()), 10000);
  return `${waiting} waiting while cut off, kept through a page reload; heats run ${before} -> ${await heatsRun()}`;
});

await step('Unplug the timer: the page says so, DerbyNext hears, and it finds the timer again', async () => {
  await waitFor('the timer (again, after the reload)', connected, 30000);
  const before = current;
  await page.evaluate(() => window.__fakePort.unplug());
  try {
    await waitFor('the page to notice', async () => !(await connected()), 10000);
  } catch (err) {
    throw new Error(`${err.message}; messages: ${(await text('messages')).split('\n').slice(0, 6).join(' | ')}`);
  }
  const why = (await text('status')).split('\n').filter(Boolean).slice(0, 2).join(': ');
  const heard = await waitFor('DerbyNext to hear', async () => {
    const t = (await raceState()).timer;
    return /closed|unplugged|lost/i.test(t.message) ? t.message : null;
  }, 10000);
  await waitFor('the timer again', async () => current !== before && await connected(), 30000);
  return `page: ${why}; DerbyNext: ${heard}; found again`;
});

await step('The round finishes, every heat with results', async () => {
  const state = await waitFor('the round to finish', async () => {
    const s = await raceState();
    return s.rounds[0].heatsRun >= s.rounds[0].heatsScheduled ? s : null;
  }, 120000);
  return `${state.rounds[0].heatsRun} of ${state.rounds[0].heatsScheduled} heats`;
});

await step('No page errors', async () => {
  expect(problems.length === 0, problems.join('; '));
});

await browser.close();
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} steps passed`);
process.exit(passed === results.length ? 0 : 1);
