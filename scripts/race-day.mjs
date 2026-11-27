// A whole race day on a fresh DerbyNext, through its pages, as people would
// do it: racers, check-in, photos, lanes and schedules, two kiosk screens and
// scenes, a round raced by the simulated timer and one by the timer on this
// computer (the fake FastTrack timer), standings, judging, awards, printables,
// export, the race log, every page at phone width, and that the old .php
// addresses (action.php too) are gone.
//
//   npm run fake-timer -- --start-delay 1 --reset-delay 1 --dnf-rate 0.1
//                                          # a fresh race, the fake timer on this computer
//   node scripts/race-day.mjs [server-url] [screenshots-folder]
//
// (npm run fake-timer starts the server with DERBYNEXT_TIMER_COMMAND running
// timer/testing/fake-fasttrack-q.ts as the timer's port.) Needs
// playwright-core and a Chromium (CHROME=path, as browser-check.ts). Exits
// non-zero if any step fails.

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const B = (process.argv[2] ?? 'http://localhost:8000').replace(/\/$/, '');
const SHOTS = process.argv[3] ?? join(root, 'race-day-shots');
mkdirSync(SHOTS, { recursive: true });
const PICS = join(root, 'apps/server/test/fixtures/photos');
const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
const executablePath = process.env.CHROME || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));
const b = await chromium.launch(executablePath ? { executablePath } : {});
const results = [];
const problems = [];
const watch = (page, label) => {
  page.on('pageerror', (e) => problems.push(`${label} pageerror ${page.url()}: ${e.message}`));
  page.on('console', (m) => {
    // Timer Test asks for a timer log the fake timer may not have sent yet
    if (m.type() === 'error' && !(page.url().includes('/timer-test') && m.text().includes('status of 409'))) {
      problems.push(`${label} console ${page.url()}: ${m.text()}`);
    }
  });
  page.on('response', (r) => {
    // (Timer Test asks for a timer log the fake timer may not have sent yet)
    if (r.status() >= 400 && !r.url().includes('favicon') && !r.url().includes('render-document')
      && !(r.status() === 409 && r.url().includes('/api/queries/timer.log'))) {
      problems.push(`${label} ${r.status()} ${r.request().method()} ${r.url()}`);
    }
  });
  page.on('dialog', (d) => d.accept());
};
// The Race Console's rounds: Race the named one, unless it's already up
async function raceRound(name) {
  const row = page.locator('#dn-coord-rounds-manager .dn-list-item', { hasText: name }).first();
  await row.waitFor();
  const race = row.locator('button', { hasText: /^Race$/ });
  if (await race.count()) await race.click();
}
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, note: note ?? '', ms: Date.now() - t0 });
    console.log(`PASS ${name}${note ? ` — ${note}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, note: err.message.split('\n')[0], ms: Date.now() - t0 });
    console.log(`FAIL ${name} — ${err.message.split('\n').slice(0, 3).join(' | ')}`);
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
watch(page, 'coord');
const api = async (path) => (await page.request.get(B + path)).json();
const waitFor = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
};

await step('Home page loads for a visitor', async () => {
  await page.goto(B + '/');
  expect((await page.title()).length > 0, 'no title');
});

await step('Sign in as Race Coordinator', async () => {
  await page.goto(B + '/login');
  await page.selectOption('#dn-login-role', 'RaceCoordinator');
  await page.fill('#dn-login-password', 'wrong');
  await page.click('#dn-login-form button[type=submit]');
  await page.waitForTimeout(600);
  expect(await page.isVisible('#dn-login-error'), 'no error for a wrong password');
  await page.fill('#dn-login-password', 'doyourbest');
  await Promise.all([page.waitForNavigation(), page.click('#dn-login-form button[type=submit]')]);
  return page.url();
});

const racers = [
  ['Ava', 'Lopez', 'Red Rocket', 'Lions'], ['Ben', 'Ortiz', 'Blue Bolt', 'Lions'], ['Cara', 'Nguyen', 'Comet', 'Lions'],
  ['Dev', 'Patel', 'Thunder', 'Lions'], ['Eli', 'Brooks', 'Stripes', 'Tigers'], ['Fay', 'Chen', 'Zoom', 'Tigers'],
  ['Gabe', 'Reyes', 'Lightning', 'Tigers'], ['Hana', 'Kim', 'Flash', 'Tigers'],
];
// The dialogs' fields, by their labels
const dlg = () => page.locator('dialog.dn-dialog[open]');
const dlgField = (label) => dlg().locator('label.dn-field', { hasText: label }).locator('input, select').first();
const dlgOk = async () => {
  await dlg().locator('footer button').last().click();
  await page.waitForSelector('dialog.dn-dialog[open]', { state: 'detached' });
  await page.waitForTimeout(300);
};

await step('Groups: add the Lions and Tigers dens', async () => {
  await page.goto(B + '/racing-groups');
  await page.waitForTimeout(800);
  for (const den of ['Lions', 'Tigers']) {
    await page.locator('button', { hasText: /^Add / }).first().click();
    await dlgField('Name').fill(den);
    await dlgOk();
  }
  const t = await api('/api/checkin-table');
  const names = t.partitions.map((p) => p.name);
  expect(names.includes('Lions') && names.includes('Tigers'), `dens ${names.join(', ')}`);
  return names.join(', ');
});

await step('Add 8 racers on Check-In', async () => {
  await page.goto(B + '/checkin');
  await page.waitForTimeout(800);
  for (const [f, l, car, group] of racers) {
    await page.locator('button', { hasText: 'New Racer' }).click();
    await dlgField('First name').fill(f);
    await dlgField('Last name').fill(l);
    await dlgField('Car name').fill(car);
    await dlgField('Den').selectOption({ label: group });
    // The car number follows the den
    await page.waitForTimeout(100);
    await dlgOk();
  }
  const list = await api('/api/racers');
  const n = (list.racers ?? list).length;
  expect(n === 8, `expected 8 racers, got ${n}`);
  return `car numbers ${(list.racers ?? list).map((r) => r.carnumber).join(',')}`;
});

await step('Check in 7 racers (Hana stays out)', async () => {
  await page.goto(B + '/checkin');
  await page.waitForTimeout(800);
  for (const [f, l] of racers.slice(0, 7)) {
    const row = page.locator('table.dn-table tbody tr', { hasText: `${l}, ${f}` }).first();
    await row.locator('button.dn-checkin-pass').click();
    await page.waitForTimeout(300);
  }
  const progress = await page.textContent('.dn-checkin-progress');
  expect(/7 of 8/.test(progress ?? ''), `progress says ${progress}`);
  await page.screenshot({ path: `${SHOTS}/01-checkin.png` });
  return progress;
});

await step('Racer photos: upload 4, give out 3, crop one', async () => {
  await page.goto(B + '/photos?repo=head');
  await page.waitForTimeout(600);
  await page.setInputFiles('#dn-photos-file', [join(PICS, 'kid1.jpg'), join(PICS, 'kid2.jpg'), join(PICS, 'kid3.jpg'), join(PICS, 'kid1.jpg')]);
  await page.waitForFunction(() => document.querySelectorAll('#dn-photos-tray .dn-photo-thumb').length >= 4, null, { timeout: 20000 });
  const card = (name) => page.locator('#dn-photos-grid .dn-racer-photo', { hasText: name }).first();
  await page.locator('#dn-photos-tray .dn-photo-thumb').first().dragTo(card('Ava Lopez'));
  await page.waitForTimeout(700);
  await page.locator('#dn-photos-tray .dn-photo-thumb').first().click();
  await card('Ben Ortiz').click();
  await page.waitForTimeout(700);
  await page.locator('#dn-photos-tray .dn-photo-thumb').first().dragTo(card('Eli Brooks'));
  await page.waitForTimeout(700);
  await card('Ava Lopez').locator('.dn-photo-slot').click();
  await page.waitForSelector('#dn-photo-editor[open]');
  await page.waitForTimeout(500);
  await page.click('[data-edit="square"]');
  await page.click('[data-edit="crop"]');
  await page.waitForTimeout(2500);
  await page.click('#dn-photo-editor button[value="close"]');
  const lib = await api('/api/photos?repo=head');
  const given = lib.racers.filter((r) => r.photo).map((r) => r.name);
  expect(given.length === 3, `photos given to ${given.join(', ')}`);
  await page.screenshot({ path: `${SHOTS}/02-photos.png`, fullPage: true });
  return `given to ${given.join(', ')}; ${lib.photos.filter((p) => !p.assignedTo.length).length} left in the tray`;
});

await step('Settings: lanes prompt, then 4 lanes, then schedules', async () => {
  await page.goto(B + '/settings');
  await page.waitForTimeout(600);
  expect(await page.isVisible('#dn-settings-lanes-needed'), 'no lane prompt on a new race');
  expect(await page.isDisabled('#dn-settings-rounds button'), 'Generate Schedule enabled with no lanes');
  await page.fill('#dn-settings-lanes-quick', '4');
  await page.click('#dn-settings-lanes-save');
  await page.waitForTimeout(600);
  const generate = page.locator('#dn-settings-rounds button:has-text("Generate Schedule")');
  for (let i = 0; i < 5 && await generate.count() > 0; ++i) {
    await generate.first().click();
    await page.waitForTimeout(800);
  }
  const s = await api('/api/settings');
  const sched = s.rounds.map((r) => `${r.className}:${r.heatsScheduled}`);
  expect(s.rounds.every((r) => r.heatsScheduled > 0), `schedules ${sched}`);
  return sched.join(', ');
});

// A TV and a second screen for kiosks
const tvCtx = await b.newContext({ viewport: { width: 1920, height: 1080 } });
const tv = await tvCtx.newPage();
watch(tv, 'tv');
const tv2 = await tvCtx.newPage();
watch(tv2, 'tv2');
await step('Two screens open /kiosk and show up on the Screens', async () => {
  await tv.goto(B + '/kiosk?address=projector');
  await tv2.goto(B + '/kiosk?address=hall-tv');
  await page.goto(B + '/kiosk-dashboard');
  await page.waitForSelector('[data-address="projector"]');
  await page.waitForSelector('[data-address="hall-tv"]');
  expect((await tv.evaluate(() => document.getElementById('dn-kiosk-app').dataset.showing)) === 'kiosks/identify.kiosk', 'new screen not identifying');
});

await step('Name the projector Main; the Racing scene puts it to work; the hall TV shows On Deck', async () => {
  const input = page.locator('[data-address="projector"] input[type=text]');
  await input.fill('Main');
  await input.press('Enter');
  await page.waitForTimeout(500);
  // The scenes only have Main: the second screen gets its page by hand
  await page.selectOption('[data-address="hall-tv"] select', 'kiosks/ondeck.kiosk');
  await waitFor(async () => (await tv2.evaluate(() => document.getElementById('dn-kiosk-app').dataset.showing)) === 'kiosks/ondeck.kiosk', 8000, 'the hall TV to show On Deck');
  await page.click('.dn-scene:has-text("Racing")');
  await waitFor(async () => (await tv.evaluate(() => document.getElementById('dn-kiosk-app').dataset.showing)) === 'kiosks/now-racing.kiosk', 8000, 'Main to show Now Racing');
  await page.waitForTimeout(1000);
  expect((await tv2.evaluate(() => document.getElementById('dn-kiosk-app').dataset.showing)) === 'kiosks/ondeck.kiosk', 'the Racing scene changed the unnamed screen');
  await page.screenshot({ path: `${SHOTS}/03-kiosk-dashboard.png`, fullPage: true });
});

await step('Simulated timer on; Start Racing; it races the Lions round', async () => {
  await page.goto(B + '/settings');
  await page.waitForTimeout(500);
  await page.fill('#dn-sim-delay', '1');
  await page.press('#dn-sim-delay', 'Tab');
  await page.waitForTimeout(300);
  await page.check('#dn-sim-enabled');
  await page.waitForTimeout(500);
  await page.goto(B + '/coordinator');
  await page.waitForTimeout(800);
  await raceRound('Lions');
  await page.waitForTimeout(500);
  const label = await page.textContent('#dn-coord-racing-btn');
  if (/start/i.test(label ?? '')) await page.click('#dn-coord-racing-btn');
  await page.waitForTimeout(3000);
  expect((await page.textContent('#dn-coord-timer'))?.includes('Simulated'), 'console has no Simulated tag');
  await tv.screenshot({ path: `${SHOTS}/04-now-racing-sim.png` });
  const done = await waitFor(async () => {
    const st = await api('/api/race/state');
    const lions = st.rounds.find((r) => r.className === 'Lions');
    return lions.heatsRun === lions.heatsScheduled ? lions : null;
  }, 90000, 'the Lions round to finish');
  return `${done.heatsRun} heats`;
});

await step('Now Racing showed results with places; On Deck followed along', async () => {
  const shown = await tv.evaluate(() => ({
    title: document.querySelector('.dk-banner-title')?.textContent,
    places: [...document.querySelectorAll('.dk-place')].map((e) => e.textContent).filter(Boolean),
    sim: !document.querySelector('.dk-simulated')?.hidden,
  }));
  await tv.screenshot({ path: `${SHOTS}/05-now-racing-results.png` });
  await tv2.screenshot({ path: `${SHOTS}/06-ondeck.png` });
  expect(shown.sim, 'no Simulated timer badge on Now Racing');
  return `${shown.title}; places ${shown.places.join(' ')}`;
});

await step('Simulated timer off; the timer on this computer (the fake FastTrack) races the Tigers', async () => {
  await page.goto(B + '/settings');
  await page.waitForTimeout(500);
  await page.uncheck('#dn-sim-enabled');
  await page.waitForTimeout(800);
  const ports = await page.$$eval('#dn-local-timer-port option', (os) => os.map((o) => o.value));
  expect(ports.includes('test-command'),
    'start the server with DERBYNEXT_TIMER_COMMAND set to the fake timer (see the top of this file)');
  await page.check('#dn-local-timer-enabled');
  await waitFor(async () => (await api('/api/settings')).localTimer.state === 'connected', 30000, 'the timer to be found');
  await page.goto(B + '/coordinator');
  await page.waitForTimeout(800);
  await raceRound('Tigers');
  await page.waitForTimeout(800);
  // Racing stops at the end of a round; start it again for this one
  if (/start/i.test(await page.textContent('#dn-coord-racing-btn') ?? '')) await page.click('#dn-coord-racing-btn');
  const done = await waitFor(async () => {
    const st = await api('/api/race/state');
    const t = st.rounds.find((r) => r.className === 'Tigers');
    return t.heatsScheduled > 0 && t.heatsRun === t.heatsScheduled ? t : null;
  }, 150000, 'the Tigers round to finish');
  const st = await api('/api/race/state');
  expect(!st.timer.simulated, 'still simulated');
  const local = (await api('/api/settings')).localTimer;
  return `${done.heatsRun} heats; timer: ${st.timer.message}; ${local.model} (${local.identifier})`;
});

await step('Results by racer and standings add up', async () => {
  const rr = await api('/api/racer-results');
  const raced = rr.racers.filter((r) => r.heats.length > 0);
  await page.goto(B + '/standings');
  await page.waitForTimeout(800);
  const rows = await page.locator('#dn-standings-body tr').count();
  await page.screenshot({ path: `${SHOTS}/07-standings.png`, fullPage: true });
  expect(raced.length === 7 && rows >= 7, `${raced.length} raced, ${rows} standings rows`);
  const dnf = rr.racers.flatMap((r) => r.heats).filter((h) => h.finishtime === '9.999').length;
  return `${raced.length} racers raced; ${rows} standings rows; ${dnf} did-not-finish times`;
});

await step('Judging: a design award given out', async () => {
  const made = await page.evaluate(() => fetch('api/actions/award.edit', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ awardid: 'new', awardtypeid: 1, name: 'Best Design', class_and_rank: '0,0' }),
  }).then((r) => r.json()));
  expect(made.ok === true, 'could not make the award');
  await page.goto(B + '/judging');
  await page.waitForTimeout(800);
  const select = page.locator('#dn-judging-root .dn-list-item', { hasText: 'Best Design' }).locator('select').first();
  const options = await select.locator('option').allTextContents();
  await select.selectOption({ index: 2 });
  await page.waitForTimeout(600);
  const list = await (await page.request.get(B + '/api/queries/award.list')).json();
  const given = (list.awards ?? []).find((a) => a.awardname === 'Best Design');
  expect(given && Number(given.racerid) > 0, 'Best Design has no winner');
  return `winner: ${options[2]}`;
});

await step('Present Awards: present and reveal; the award screen follows', async () => {
  await page.goto(B + '/kiosk-dashboard');
  await page.click('.dn-scene:has-text("Awards")');
  await waitFor(async () => (await tv.evaluate(() => document.getElementById('dn-kiosk-app').dataset.showing)) === 'kiosks/award-presentations.kiosk', 8000, 'Main to show awards');
  await page.goto(B + '/awards');
  await page.waitForTimeout(800);
  const present = page.locator('#dn-awards-list button:has-text("Present")');
  expect(await present.count() > 0, 'no awards to present');
  await present.first().click();
  await page.waitForTimeout(800);
  await page.click('#dn-awards-reveal-btn');
  const shown = await waitFor(async () => tv.evaluate(() => document.querySelector('.dk-award.dk-revealed .dk-award-recipient')?.textContent), 8000, 'the winner on the award screen');
  await tv.screenshot({ path: `${SHOTS}/08-award-screen.png` });
  return `${await tv.textContent('.dk-award-name')}: ${shown}`;
});

await step('Wrap-Up scene: standings on Main', async () => {
  await page.goto(B + '/kiosk-dashboard');
  await page.click('.dn-scene:has-text("Wrap-Up")');
  await waitFor(async () => (await tv.evaluate(() => document.getElementById('dn-kiosk-app').dataset.showing)) === 'kiosks/standings.kiosk', 8000, 'standings on Main');
  await tv.waitForTimeout(9000);
  await tv.screenshot({ path: `${SHOTS}/09-standings-screen.png` });
  return await tv.textContent('.dk-banner-title');
});

await step('Printing: every document opens a PDF link with racers chosen', async () => {
  await page.goto(B + '/print');
  await page.waitForSelector('#dn-print-doc');
  const docs = await page.locator('#dn-print-doc option').evaluateAll((os) => os.map((o) => o.value));
  const statuses = [];
  for (const d of docs) {
    await page.selectOption('#dn-print-doc', d);
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('#dn-print-open')]);
    const url = popup.url();
    await popup.close();
    const res = await page.request.get(url);
    statuses.push(`${d}:${res.status()}`);
  }
  const ok = statuses.filter((s) => s.endsWith(':200')).length;
  return `${docs.length} documents; ${ok} made PDFs here (${statuses.filter((s) => !s.endsWith(':200')).join(' ') || 'all'})`;
});

await step('Export: JSON and workbook downloads', async () => {
  await page.goto(B + '/export');
  await page.waitForTimeout(600);
  const buttons = await page.locator('#dn-export-root a, #dn-export-root button').allTextContents();
  const exp = await page.request.get(B + '/api/export');
  expect(exp.status() === 200, `/api/export ${exp.status()}`);
  const body = await exp.json();
  return `${buttons.map((t) => t.trim()).filter(Boolean).join(' / ')}; sheets: ${Object.keys(body.sheets ?? body).slice(0, 6).join(', ')}`;
});

await step('Race Log log lists the day', async () => {
  await page.goto(B + '/history');
  await page.waitForTimeout(1000);
  const text = await page.textContent('#dn-history-events');
  expect(text && text.length > 50, 'history empty');
  expect(!/<b>/.test(text), 'raw HTML in history');
  const h = await api('/api/history');
  return `${h.events.length} events`;
});

await step('Every page at phone width: no sideways scrolling, no errors', async () => {
  const phone = await (await b.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState() })).newPage();
  watch(phone, 'phone');
  const wide = [];
  for (const path of ['/', '/checkin', '/photos?repo=head', '/photos?repo=car', '/settings', '/coordinator', '/kiosk-dashboard',
    '/ondeck', '/racer-results', '/standings', '/awards', '/judging', '/history', '/print', '/export', '/setup', '/about',
    '/import', '/racing-groups', '/awards-editor', '/playlist', '/scenes', '/timer-test', '/vote', '/sample-roster']) {
    await phone.goto(B + path);
    await phone.waitForTimeout(700);
    const sw = await phone.evaluate(() => document.documentElement.scrollWidth);
    if (sw > 392) wide.push(`${path}:${sw}`);
  }
  expect(wide.length === 0, `scrolls sideways: ${wide.join(' ')}`);
});

await step('The old .php addresses are gone, action.php too', async () => {
  const codes = [];
  for (const path of ['/kiosk.php?page=kiosks/now-racing.kiosk', '/coordinator.php', '/photo-thumbs.php?repo=head',
    '/standings.php', '/checkin.php', '/action.php?query=poll.coordinator']) {
    const r = await page.request.get(B + path, { maxRedirects: 0 });
    codes.push(`${path.split('?')[0]}:${r.status()}`);
  }
  const api = await page.request.get(B + '/api/queries/poll.coordinator');
  codes.push(`/api/queries/poll.coordinator:${api.status()}`);
  expect(codes.slice(0, -1).every((c) => c.endsWith(':404')) && codes.at(-1).endsWith(':200'), codes.join(' '));
  return codes.join(' ');
});

await b.close();
console.log('\n==== SUMMARY ====');
console.log(`${results.filter((r) => r.ok).length}/${results.length} steps passed`);
// The wrong password tried on purpose answers 401
const unexpected = [...new Set(problems)].filter((p) => !/api\/auth\/login|status of 401/.test(p));
console.log('PROBLEMS', JSON.stringify(unexpected, null, 1));
process.exit(results.every((r) => r.ok) && unexpected.length === 0 ? 0 : 1);
