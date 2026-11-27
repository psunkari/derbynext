// The site admin's pages (DERBYNEXT_HOSTED=1 with DERBYNEXT_POSTGRES): only
// accounts in DERBYNEXT_ADMIN_EMAILS; approving, closing, caps, helping as
// Owner (logged, and the Owners see it), moving and deleting races.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ACCOUNT_COOKIE } from '../src/accounts/accounts.ts';
import { hostedAccounts } from '../src/accounts/race-access.ts';
import { hosted, raceForSlug, serverPool } from '../src/db/race-db.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let race: RaceServer;
let origin = '';
let admin = '';
const adminEmail = `admin-${Date.now()}@example.com`;
let saved: { passwords?: string; admins?: string } = {};

const stamp = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const mails = () => (hostedAccounts().mailer as unknown as { sent: { to: string; subject: string; text: string }[] }).sent;
const cookieFrom = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0] ?? '';
const post = (path: string, fields: Record<string, string>, cookie = '') => fetch(new URL(path, origin), {
  method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
  body: new URLSearchParams(fields),
});
const get = (path: string, cookie = '') => fetch(new URL(path, origin), { redirect: 'manual', headers: cookie ? { cookie } : {} });

async function signIn(email = `someone-${stamp()}@example.com`): Promise<string> {
  const n = mails().length;
  await post('/account/link', { email });
  const token = new URL(/https?:\/\/\S+/.exec(mails().slice(n).find((m) => m.to === email)!.text)![0]).searchParams.get('token')!;
  return cookieFrom(await post('/account/signin', { token }), ACCOUNT_COOKIE);
}

/** A race asked for by a new account (pending): its address and the Owner's cookie. */
async function requested(): Promise<{ slug: string; owner: string }> {
  const owner = await signIn();
  const slug = `adm-${stamp()}`;
  const made = await post('/account/new-race', { slug, name: `Race ${slug}`, club: 'Pack 1', time_zone: 'America/Chicago',
    date: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10), racers: '30', note: 'Hello' }, owner);
  assert.equal(made.status, 303);
  return { slug, owner };
}

before(async () => {
  if (skip) return;
  saved = { passwords: process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS, admins: process.env.DERBYNEXT_ADMIN_EMAILS };
  delete process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
  process.env.DERBYNEXT_ADMIN_EMAILS = `someone-else@example.com, ${adminEmail.toUpperCase()}`;
  race = await startRaceServer('derbynext-site-admin-');
  origin = new URL(race.baseUrl).origin;
  admin = await signIn(adminEmail);
});
after(async () => {
  if (saved.passwords !== undefined) process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS = saved.passwords;
  if (saved.admins === undefined) delete process.env.DERBYNEXT_ADMIN_EMAILS;
  else process.env.DERBYNEXT_ADMIN_EMAILS = saved.admins;
  await race?.close();
});

test('only site admins reach /admin', { skip }, async () => {
  assert.equal((await get('/admin')).headers.get('location'), `/account?next=${encodeURIComponent('/admin')}`);
  const someone = await signIn();
  assert.equal((await get('/admin', someone)).status, 403);
  assert.equal((await post('/admin/race/x/delete', { confirm: 'x' }, someone)).status, 403);
  assert.equal((await get('/admin', admin)).status, 200);
});

test('the admin answers a request; closes and reopens a race; changes its caps — all logged', { skip }, async () => {
  const { slug, owner } = await requested();
  const list = await (await get('/admin?status=pending', admin)).text();
  assert.match(list, new RegExp(`href="/admin/race/${slug}"`));
  const one = await (await get(`/admin/race/${slug}`, admin)).text();
  assert.match(one, /Waiting[\s\S]*America\/Chicago[\s\S]*0 of 200 \(expected 30\)[\s\S]*Hello/);

  assert.equal((await post(`/admin/race/${slug}/decide`, { status: 'approved', note: 'Welcome' }, admin)).headers.get('location'),
    `/admin/race/${slug}?msg=approved`);
  assert.ok(mails().some((m) => m.subject === `Race ${slug} is approved` && /Welcome/.test(m.text)), 'the Owner is told');
  assert.equal((await get(`/${slug}/standings`)).status, 200, 'open to everyone');
  assert.match((await post(`/admin/race/${slug}/decide`, { status: 'declined' }, admin)).headers.get('location') ?? '', /err=status/);

  await post(`/admin/race/${slug}/open`, { open: '0', note: 'Spam?' }, admin);
  assert.equal((await get(`/${slug}/standings`)).status, 403, 'closed: team only');
  assert.match(await (await get(`/${slug}/`, owner)).text(), /The site's organizer closed this race/);
  await post(`/admin/race/${slug}/open`, { open: '1' }, admin);
  assert.equal((await get(`/${slug}/standings`)).status, 200);

  assert.match((await post(`/admin/race/${slug}/caps`, { racers: '0', media_mb: '10' }, admin)).headers.get('location') ?? '', /err=caps/);
  await post(`/admin/race/${slug}/caps`, { racers: '350', media_mb: '4096' }, admin);
  assert.equal((await raceForSlug(slug))?.maxRacers, 350);

  const log = await (await get(`/admin/race/${slug}`, admin)).text();
  for (const what of ['approved', 'closed', 'reopened', 'caps']) assert.match(log, new RegExp(`<td>${what}</td>`), what);
  assert.match(await (await get('/admin/log', admin)).text(), new RegExp(`<td>${slug}</td>`));
});

test('helping as Owner: full access with a banner; the Owners see it; done helping ends it', { skip }, async () => {
  const { slug, owner } = await requested();
  assert.equal((await get(`/${slug}/`, admin)).status, 403, 'a pending race is shut to the admin as to anyone');
  const help = await post(`/admin/race/${slug}/help`, {}, admin);
  assert.equal(help.headers.get('location'), `/${slug}/`);
  const home = await (await get(`/${slug}/`, admin)).text();
  assert.match(home, /Site admin, helping as Owner/);
  assert.match(home, /· Owner/);
  const add = await fetch(new URL(`/${slug}/api/actions/racer.add`, origin), { method: 'POST',
    headers: { cookie: admin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ firstname: 'Help', lastname: 'Er' }) });
  assert.equal(add.status, 200, 'can do what an Owner does');
  const people = await (await get(`/${slug}/people`, owner)).text();
  assert.match(people, new RegExp(`Site admin activity[\\s\\S]*${adminEmail}</td><td>helping`), 'the Owner sees it');
  assert.doesNotMatch(people, new RegExp(`${adminEmail}</td><td>Owner`), 'not one of the race\'s people');

  assert.equal((await post(`/${slug}/help/end`, {}, admin)).headers.get('location'), `/admin/race/${slug}`);
  assert.equal((await get(`/${slug}/`, admin)).status, 403, 'done');
  assert.match(await (await get(`/${slug}/people`, owner)).text(), /done helping/);
});

test('moving a race: the new address works, the old one is gone, its folder moves with it', { skip }, async () => {
  const { slug, owner } = await requested();
  await post(`/admin/race/${slug}/decide`, { status: 'approved' }, admin);
  const rows = (await (await serverPool()).query(`SELECT itemvalue FROM derby_data.raceinfo ri JOIN derby_data.races r ON r.race_id = ri.race_id
    WHERE r.slug = $1 AND itemkey = 'photo-directory'`, [slug])).rows as { itemvalue: string }[];
  const photos = rows[0]?.itemvalue;
  assert.ok(photos && photos.includes(`/hosted/${slug}`), `the photo folder is under the race's folder: ${photos}`);
  mkdirSync(photos, { recursive: true });
  writeFileSync(join(photos, 'kept.txt'), 'x');

  const to = `${slug}-new`;
  assert.match((await post(`/admin/race/${slug}/address`, { to: 'admin' }, admin)).headers.get('location') ?? '', /err=slug/);
  assert.equal((await post(`/admin/race/${slug}/address`, { to }, admin)).headers.get('location'), `/admin/race/${to}?msg=address`);
  assert.equal((await get(`/${slug}/`)).status, 404);
  assert.equal((await get(`/${to}/standings`)).status, 200);
  assert.match(await (await get(`/${to}/`, owner)).text(), /· Owner/, 'its people keep their roles');
  const moved = ((await (await serverPool()).query(`SELECT itemvalue FROM derby_data.raceinfo ri JOIN derby_data.races r ON r.race_id = ri.race_id
    WHERE r.slug = $1 AND itemkey = 'photo-directory'`, [to])).rows[0] as { itemvalue: string }).itemvalue;
  assert.equal(moved, photos.replace(`/hosted/${slug}`, `/hosted/${to}`));
  assert.ok(existsSync(join(moved, 'kept.txt')), 'the files moved');
  assert.ok(!existsSync(photos));
});

test('deleting a race needs its address typed, then takes everything with it', { skip }, async () => {
  const { slug, owner } = await requested();
  assert.match((await post(`/admin/race/${slug}/delete`, { confirm: 'nope' }, admin)).headers.get('location') ?? '', /err=confirm/);
  assert.equal((await post(`/admin/race/${slug}/delete`, { confirm: slug }, admin)).headers.get('location'), '/admin?msg=deleted');
  assert.equal((await get(`/${slug}/`, owner)).status, 404);
  assert.equal(await raceForSlug(slug), null);
  assert.doesNotMatch(await (await get('/account', owner)).text(), new RegExp(slug), 'gone from the Owner\'s races');
  assert.match(await (await get('/admin/log', admin)).text(), new RegExp(`<td>${slug}</td><td>${adminEmail}</td><td>deleted`), 'the log keeps it');
  // The Owner may ask again (the pending request went with the race)
  assert.equal((await post('/account/new-race', { slug: `${slug}-2`, name: 'Again', time_zone: 'UTC',
    date: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10) }, owner)).status, 303);
});
