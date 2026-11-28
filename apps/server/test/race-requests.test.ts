// Asking for a hosted race (DERBYNEXT_HOSTED=1 with DERBYNEXT_POSTGRES): the
// race is made pending with the asker its Owner; only its team and paired
// devices see it until the site admin approves it.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ACCOUNT_COOKIE } from '../src/accounts/accounts.ts';
import { hostedAccounts } from '../src/accounts/race-access.ts';
import { checkRequest, RaceRequests } from '../src/accounts/race-requests.ts';
import { hosted, raceIdForSlug, serverPool } from '../src/db/race-db.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let race: RaceServer;
let origin = '';
let saved: { passwords?: string; admin?: string } = {};

before(async () => {
  if (skip) return;
  race = await startRaceServer('derbynext-requests-');
  origin = new URL(race.baseUrl).origin;
  saved = { passwords: process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS, admin: process.env.DERBYNEXT_ADMIN_EMAILS };
  delete process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
  process.env.DERBYNEXT_ADMIN_EMAILS = 'site-admin@example.com';
});
after(async () => {
  if (saved.passwords !== undefined) process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS = saved.passwords;
  if (saved.admin === undefined) delete process.env.DERBYNEXT_ADMIN_EMAILS;
  else process.env.DERBYNEXT_ADMIN_EMAILS = saved.admin;
  await race?.close();
});

const stamp = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const unique = (name: string) => `${name}-${stamp()}@example.com`;
const mails = () => (hostedAccounts().mailer as unknown as { sent: { to: string; subject: string; text: string }[] }).sent;
const cookieFrom = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0] ?? '';
const post = (path: string, fields: Record<string, string>, cookie = '') => fetch(new URL(path, origin), {
  method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
  body: new URLSearchParams(fields),
});
const get = (path: string, cookie = '') => fetch(new URL(path, origin), { redirect: 'manual', headers: cookie ? { cookie } : {} });

async function signIn(email = unique('someone')): Promise<string> {
  const before = mails().length;
  await post('/account/link', { email });
  const token = new URL(/https?:\/\/\S+/.exec(mails().slice(before).find((m) => m.to === email)!.text)![0]).searchParams.get('token')!;
  return cookieFrom(await post('/account/signin', { token }), ACCOUNT_COOKIE);
}

const inAYear = () => new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
const ask = (cookie: string, fields: Record<string, string>) => post('/account/new-race', {
  name: 'Pack 9 Derby', club: 'Pack 9', date: inAYear(), racers: '40', note: 'We race every January.', time_zone: 'Pacific/Kiritimati', ...fields }, cookie);

test('what a request must have', { skip: false }, () => {
  const ok = { slug: 'pack9-2027', name: 'Pack 9', club: '', date: '2027-01-20', expectedRacers: 40, note: '', timeZone: 'America/Chicago' };
  const today = new Date('2026-11-26T12:00:00Z');
  assert.equal(checkRequest(ok, today), null);
  assert.equal(checkRequest({ ...ok, expectedRacers: null }, today), null, 'racers may be left out');
  assert.equal(checkRequest({ ...ok, slug: 'admin' }, today), 'slug');
  assert.equal(checkRequest({ ...ok, slug: 'Pack9' }, today), 'slug');
  assert.equal(checkRequest({ ...ok, name: ' ' }, today), 'name');
  assert.equal(checkRequest({ ...ok, date: '2026-02-30' }, today), 'date');
  assert.equal(checkRequest({ ...ok, date: '2025-01-20' }, today), 'date', 'not in the past');
  assert.equal(checkRequest({ ...ok, date: '2030-01-20' }, today), 'date', 'not years away');
  assert.equal(checkRequest({ ...ok, expectedRacers: 0 }, today), 'racers');
  assert.equal(checkRequest({ ...ok, timeZone: 'Mars/Olympus' }, today), 'time-zone');
  assert.equal(checkRequest({ ...ok, timeZone: '' }, today), 'time-zone');
});

test('asking for a race makes it pending, with the asker its Owner; the site admin hears of it; one waits at a time', { skip }, async () => {
  assert.equal((await get('/account/new-race')).headers.get('location'), `/account?next=${encodeURIComponent('/account/new-race')}`);
  const cookie = await signIn();
  const form = await (await get('/account/new-race', cookie)).text();
  assert.match(form, /Ask for this race/);
  assert.match(form, /<option value="America\/Chicago">America\/Chicago<\/option>/, 'time zones to choose from');
  const slug = `req-${stamp()}`;
  const bad = await ask(cookie, { slug: 'login' });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /lower-case letters[\s\S]*value="Pack 9 Derby"/, 'the form comes back filled in');

  const before = mails().length;
  const made = await ask(cookie, { slug });
  assert.equal(made.status, 303);
  assert.equal(made.headers.get('location'), `/${slug}/`);
  const toAdmin = mails().slice(before).find((m) => m.to === 'site-admin@example.com');
  assert.ok(toAdmin, 'the site admin is told');
  assert.match(toAdmin.text, new RegExp(`/${slug}/[\\s\\S]*Pack 9 Derby[\\s\\S]*Racers:   40[\\s\\S]*We race every January[\\s\\S]*races.ts approve ${slug}`));
  const row = (await (await serverPool()).query('SELECT status, name, club, expected_racers, time_zone FROM derby_data.races WHERE slug = $1', [slug])).rows[0];
  assert.deepEqual(row, { status: 'pending', name: 'Pack 9 Derby', club: 'Pack 9', expected_racers: 40, time_zone: 'Pacific/Kiritimati' });

  const home = await (await get(`/${slug}/`, cookie)).text();
  assert.match(home, /· Owner/);
  assert.match(home, /Waiting for approval/);
  assert.match(home, /Pack 9 Derby/, 'the race is named as asked');
  assert.match(await (await get('/account', cookie)).text(), new RegExp(`${slug}</a> — Owner \\(waiting for approval\\)`));

  const again = await ask(cookie, { slug: `${slug}-b` });
  assert.equal(again.status, 400);
  assert.match(await again.text(), /waiting for approval/);
  assert.match(await (await get('/account/new-race', cookie)).text(), new RegExp(`href="/${slug}/"`));
  const taken = await ask(await signIn(), { slug });
  assert.match(await taken.text(), /That address is taken/);
});

test('until approved, only the team and paired devices see a race; then everyone does', { skip }, async () => {
  const owner = await signIn();
  const slug = `gate-${stamp()}`;
  await ask(owner, { slug });
  const stranger = await signIn();
  for (const path of ['', 'signup', 'standings', 'kiosk?page=kiosks/welcome.kiosk', 'api/kiosk/heat']) {
    const res = await get(`/${slug}/${path}`, stranger);
    assert.equal(res.status, 403, path);
  }
  const shut = await (await get(`/${slug}/`)).text();
  assert.match(shut, /This race isn't open yet[\s\S]*waiting for approval[\s\S]*Sign in/);
  assert.equal((await get(`/${slug}/pair`)).status, 200, 'a device can still show its code to pair');

  // Someone the Owner invites is on the team
  const crewEmail = unique('crew');
  const before = mails().length;
  await post(`/${slug}/people/invite`, { email: crewEmail, role: 'crew' }, owner);
  const token = new URL(/https?:\/\/\S+\/account\/invite\S*/.exec(mails().slice(before).find((m) => m.to === crewEmail)!.text)![0]).searchParams.get('token')!;
  const crew = cookieFrom(await post('/account/invite', { token }), ACCOUNT_COOKIE);
  assert.equal((await get(`/${slug}/`, crew)).status, 200);

  const requests = new RaceRequests(hostedAccounts());
  assert.ok((await requests.list('pending')).some((r) => r.slug === slug));
  const told = mails().length;
  assert.equal(await requests.decide(slug, 'approved', 'Have fun!', origin), true);
  const approval = mails().slice(told).find((m) => m.subject === 'Pack 9 Derby is approved');
  assert.ok(approval, 'the Owner is told');
  assert.match(approval.text, /Have fun!/);
  assert.equal((await get(`/${slug}/standings`, stranger)).status, 200, 'open to everyone');
  assert.doesNotMatch(await (await get(`/${slug}/`, owner)).text(), /Waiting for approval/);
  assert.equal(await requests.decide('no-such-race-here', 'approved', '', origin), false);
});

test('a declined race stays closed to everyone but its team', { skip }, async () => {
  const owner = await signIn();
  const slug = `no-${stamp()}`;
  await ask(owner, { slug });
  await new RaceRequests(hostedAccounts()).decide(slug, 'declined', 'Not a derby.', origin);
  assert.equal((await get(`/${slug}/`)).status, 403);
  assert.match(await (await get(`/${slug}/`, owner)).text(), /Not approved/);
  assert.ok(await raceIdForSlug(slug));
  // Answered, so its Owner may ask again
  assert.equal((await ask(owner, { slug: `${slug}-2` })).status, 303);
});

test("a race's times are in its own time zone", { skip }, async () => {
  const { withRace } = await import('../src/http/race-context.ts');
  const { sqlDateTime } = await import('../src/db/typed-db.ts');
  const when = new Date('2027-01-20T10:00:00Z');
  assert.equal(withRace({ slug: 'x', timeZone: 'Pacific/Kiritimati' }, () => sqlDateTime(when)), '2027-01-21 00:00:00', 'UTC+14');
  assert.equal(withRace({ slug: 'x', timeZone: 'America/Los_Angeles' }, () => sqlDateTime(when)), '2027-01-20 02:00:00');
  // The race asked for in Kiritimati keeps its time zone as it's served
  const owner = await signIn();
  const slug = `tz-${stamp()}`;
  await ask(owner, { slug });
  const { raceForSlug } = await import('../src/db/race-db.ts');
  assert.equal((await raceForSlug(slug))?.timeZone, 'Pacific/Kiritimati');
});
