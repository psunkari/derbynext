// Pages at a hosted race (DERBYNEXT_HOSTED=1 with DERBYNEXT_POSTGRES): its
// own time zone, a timer that plugs into a laptop (never the server), no
// practice derby yet, and Backups instead of Race Files.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ACCOUNT_COOKIE } from '../src/accounts/accounts.ts';
import { hostedAccounts } from '../src/accounts/race-access.ts';
import { Settings } from '../src/db/settings.ts';
import { hosted, raceForSlug, raceIdForSlug } from '../src/db/race-db.ts';
import { withRace } from '../src/http/race-context.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let race: RaceServer;
let origin = '';
let slug = '';
let owner = '';
let rolePasswords: string | undefined;

before(async () => {
  if (skip) return;
  race = await startRaceServer('derbynext-hosted-pages-');
  origin = new URL(race.baseUrl).origin;
  slug = new URL(race.baseUrl).pathname.split('/')[1]!;
  rolePasswords = process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
  delete process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
  const accounts = hostedAccounts();
  const email = `owner-${Date.now()}@example.com`;
  await accounts.grantRole((await raceIdForSlug(slug))!, await accounts.findOrCreate(email), 'owner');
  const sent = (accounts.mailer as unknown as { sent: { to: string; text: string }[] }).sent;
  const n = sent.length;
  await fetch(new URL('/account/link', origin), { method: 'POST', body: new URLSearchParams({ email }) });
  const token = new URL(/https?:\/\/\S+/.exec(sent.slice(n).find((m) => m.to === email)!.text)![0]).searchParams.get('token')!;
  const signedIn = await fetch(new URL('/account/signin', origin), { method: 'POST', redirect: 'manual', body: new URLSearchParams({ token }) });
  owner = signedIn.headers.getSetCookie().find((c) => c.startsWith(`${ACCOUNT_COOKIE}=`))!.split(';')[0]!;
});
after(async () => {
  if (rolePasswords !== undefined) process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS = rolePasswords;
  await race?.close();
});

const get = (path: string) => fetch(new URL(path, race.baseUrl), { redirect: 'manual', headers: { cookie: owner } });
const act = (name: string, fields: Record<string, string>) => fetch(new URL(`api/actions/${name}`, race.baseUrl), {
  method: 'POST', headers: { cookie: owner, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
const plan = (fields: Record<string, string>) => act('plan.save', { club: 'cub-scouts', lanes: '4', timer: 'browser', groups: 'Lions\nTigers', ...fields });

test('Plan the Race asks the time zone, offers no timer on the server, and saves the time zone for the race', { skip }, async () => {
  const reply = (await (await get('api/plan')).json()) as { plan: { timer: string }; hosted?: { timeZone: string; timeZones: string[] } };
  assert.ok(reply.hosted, 'hosted details');
  assert.ok(reply.hosted.timeZones.includes('America/Denver'));
  assert.notEqual(reply.plan.timer, 'this-computer', 'never a timer on the server');

  assert.equal((await plan({ time_zone: 'Moon/Base' })).status >= 400, true, 'a made-up time zone is refused');
  const saved = await plan({ time_zone: 'America/Denver', timer: 'this-computer' });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await raceForSlug(slug))?.timeZone, 'America/Denver');
  const db = await race.db();
  assert.equal(await withRace({ slug }, async () => (await Settings.load(db)).string('derbynext-timer', '')), 'browser', '"this computer" becomes the Browser Timer');
  const again = (await (await get('api/plan')).json()) as { hosted: { timeZone: string } };
  assert.equal(again.hosted.timeZone, 'America/Denver', 'the race is served in its time zone now');
});

test('a practice derby works hosted: the race saved in its files, a pretend timer of its own, and back as it was', { skip }, async () => {
  const { HostedSimulatedTimers } = await import('../src/live/hosted-timers.ts');
  const { SimulatedTimer } = await import('../src/live/simulated-timer.ts');
  const { currentRace } = await import('../src/http/race-context.ts');
  const { hostedRaceKey, raceDb, serverPool } = await import('../src/db/race-db.ts');
  const { join } = await import('node:path');
  const db = await race.db();
  const count = async () => Number(await withRace({ slug }, async () => await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo')));
  const media = async () => ((await (await serverPool()).query(
    'SELECT path FROM derby_data.media m JOIN derby_data.races r ON r.race_id = m.race_id WHERE r.slug = $1 ORDER BY path', [slug])).rows as { path: string }[])
    .map((r) => r.path);
  const before = await count();
  const mediaBefore = await media();

  assert.match(await (await get('./')).text(), /Try a practice derby/);
  assert.equal((await get('practice')).status, 200);
  const started = await act('practice.start', {});
  assert.equal(started.status, 200, await started.clone().text());
  assert.ok(await count() > before, 'pretend racers');
  const during = await media();
  assert.ok(during.includes('before-practice.json'), 'the race saved in its files');
  assert.ok(during.some((p) => /^racers\/fake_\d+\.svg$/.test(p)), 'pretend photos in the media store');

  // The race's own pretend timer (main.ts runs this manager when hosted)
  const timers = new HostedSimulatedTimers(() => new SimulatedTimer(async () => {
    const here = currentRace()!;
    const raceDbNow = await raceDb(hostedRaceKey(here.slug));
    return { db: raceDbNow, settings: await Settings.load(raceDbNow), homedir: here.folder ?? false };
  }, () => {}), async (s) => join(race.dataDir, 'hosted', s));
  await timers.look();
  assert.deepEqual(timers.races(), [slug]);
  for (let i = 0; i < 3; i++) await timers.tick();
  const agent = await withRace({ slug }, async () => (await Settings.load(db)).string('timer-agent', ''));
  assert.equal(agent, 'DerbyNext simulated timer', 'the pretend timer is talking to this race');

  const ended = await act('practice.end', {});
  assert.equal(ended.status, 200, await ended.clone().text());
  assert.equal(await count(), before, 'the race is back as it was');
  assert.deepEqual(await media(), mediaBefore, 'the saved race and pretend photos are gone');
  await timers.look();
  await timers.tick();
  assert.deepEqual(timers.races(), [], 'its timer stops with practice');
});

test('Race Files is Backups: no files to make, open or switch; no timer on the server in Settings', { skip }, async () => {
  const page = await (await get('setup')).text();
  assert.match(page, /<h1>Backups<\/h1>/);
  assert.match(page, /class="dn-nav-link[^"]*"[^>]*>Backups</);
  assert.doesNotMatch(page, />Race Files</);
  const details = (await (await get('api/setup-details')).json()) as { hosted?: boolean };
  assert.equal(details.hosted, true);
  assert.doesNotMatch(await (await get('settings')).text(), /dn-local-timer-form/);
});

test('a race takes racers up to its cap; the site admin can raise it', { skip }, async () => {
  const { forgetSlug, serverPool } = await import('../src/db/race-db.ts');
  const db = await race.db();
  const have = Number(await withRace({ slug }, async () => await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo')) ?? 0);
  await (await serverPool()).query('UPDATE derby_data.races SET max_racers = $2 WHERE slug = $1', [slug, have + 1]);
  forgetSlug(slug);
  const add = (lastname: string) => act('racer.add', { firstname: 'Cap', lastname, carno: '' });
  assert.equal((await add('One')).status, 200, 'up to the cap');
  const over = await add('Two');
  assert.equal(over.status, 409);
  const body = (await over.json()) as { code: string; message: string };
  assert.equal(body.code, 'racer-cap');
  assert.match(body.message, new RegExp(`up to ${have + 1} racers`));
  await (await serverPool()).query('UPDATE derby_data.races SET max_racers = 200 WHERE slug = $1', [slug]);
  forgetSlug(slug);
  assert.equal((await add('Three')).status, 200, 'raised');
});

test('a snapshot with more racers than the cap is refused', { skip }, async () => {
  const { forgetSlug, serverPool } = await import('../src/db/race-db.ts');
  await (await serverPool()).query('UPDATE derby_data.races SET max_racers = 2 WHERE slug = $1', [slug]);
  forgetSlug(slug);
  try {
    const rows = [1, 2, 3].map((i) => ({ racerid: i, firstname: 'Snap', lastname: String(i), carnumber: String(100 + i) }));
    const form = new FormData();
    form.set('snapshot', new Blob([JSON.stringify([{ table: 'RegistrationInfo', 'high-water': 3, rows, missing: [] }])]), 'snapshot.json');
    const put = await fetch(new URL('api/actions/snapshot.put', race.baseUrl), { method: 'POST', headers: { cookie: owner }, body: form });
    const reply = await put.text();
    assert.match(reply, /racer-cap/);
    assert.match(reply, /has 3 racers; this race can have up to 2/);
  } finally {
    await (await serverPool()).query('UPDATE derby_data.races SET max_racers = 200 WHERE slug = $1', [slug]);
    forgetSlug(slug);
  }
});
