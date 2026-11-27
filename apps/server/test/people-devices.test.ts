// Who helps run a hosted race (DERBYNEXT_HOSTED=1 with DERBYNEXT_POSTGRES):
// Owners invite people by email and manage their roles; Owners and
// Coordinators pair shared devices, which can then do only their job.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ACCOUNT_COOKIE } from '../src/accounts/accounts.ts';
import { DEVICE_COOKIE } from '../src/accounts/devices.ts';
import { hostedAccounts } from '../src/accounts/race-access.ts';
import { Settings } from '../src/db/settings.ts';
import { hosted, raceIdForSlug, serverPool } from '../src/db/race-db.ts';
import { withRace } from '../src/http/race-context.ts';
import { purposeToken } from '../src/session/mobile-checkin-token.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let race: RaceServer;
let origin = '';
let slug = '';
let raceId = 0;
let rolePasswords: string | undefined;

before(async () => {
  if (skip) return;
  race = await startRaceServer('derbynext-people-');
  origin = new URL(race.baseUrl).origin;
  slug = new URL(race.baseUrl).pathname.split('/')[1]!;
  raceId = (await raceIdForSlug(slug))!;
  // As in production: only accounts and devices give permissions
  rolePasswords = process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
  delete process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
});
after(async () => {
  if (rolePasswords !== undefined) process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS = rolePasswords;
  await race?.close();
});

const unique = (name: string) => `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;
const post = (path: string, fields: Record<string, string>, cookie = '') => fetch(new URL(path, path.startsWith('/') ? origin : race.baseUrl), {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields),
});
const get = (path: string, cookie = '') => fetch(new URL(path, path.startsWith('/') ? origin : race.baseUrl),
  { redirect: 'manual', headers: cookie ? { cookie } : {} });
const cookieFrom = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0] ?? '';
const mails = () => (hostedAccounts().mailer as unknown as { sent: { to: string; text: string }[] }).sent;

/** Signs in (the email link, used at once) as someone with this role here (none: no role). */
async function person(role: 'owner' | 'coordinator' | 'crew' | null, email = unique(role ?? 'nobody')): Promise<{ email: string; id: number; cookie: string }> {
  const accounts = hostedAccounts();
  const account = await accounts.findOrCreate(email);
  if (role) await accounts.grantRole(raceId, account, role);
  const before = mails().length;
  await post('/account/link', { email });
  const token = new URL(/https?:\/\/\S+/.exec(mails().slice(before).find((m) => m.to === email)!.text)![0]).searchParams.get('token')!;
  return { email, id: account.id, cookie: cookieFrom(await post('/account/signin', { token }), ACCOUNT_COOKIE) };
}

/** Invites by the Owner; the invite link's token from the email. */
async function invite(owner: string, email: string, role: string): Promise<string> {
  const before = mails().length;
  const res = await post('people/invite', { email, role }, owner);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/${slug}/people?msg=invited`);
  const mail = mails().slice(before).find((m) => m.to === email);
  assert.ok(mail, 'the invite was emailed');
  return new URL(/https?:\/\/\S+\/account\/invite\S*/.exec(mail.text)![0]).searchParams.get('token')!;
}

const roleOf = async (id: number) => (await (await serverPool()).query('SELECT role FROM derby_data.race_roles WHERE race_id = $1 AND account_id = $2', [raceId, id])).rows[0]?.role;

test('an Owner invites someone; opening the invite asks, accepting signs them in with the role, once', { skip }, async () => {
  const owner = await person('owner');
  const email = unique('invited');
  const token = await invite(owner.cookie, email, 'coordinator');
  assert.match(await (await get('people', owner.cookie)).text(), new RegExp(`${email}</td><td>Coordinator`), 'the invite is waiting');

  const look = await get(`/account/invite?token=${token}`);
  assert.equal(look.status, 200);
  assert.match(await look.text(), new RegExp(`invited you to be <strong>Coordinator</strong> at the race <strong>${slug}</strong>[\\s\\S]*Accept and sign in as ${email}`));
  assert.equal(cookieFrom(look, ACCOUNT_COOKIE), '', 'opening it does nothing');
  const accepted = await post('/account/invite', { token });
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get('location'), `/${slug}/`);
  const cookie = cookieFrom(accepted, ACCOUNT_COOKIE);
  assert.match(await (await get('./', cookie)).text(), /· Coordinator/);
  assert.equal((await post('/account/invite', { token })).status, 410, 'once only');
  assert.equal((await get(`/account/invite?token=${token}`)).status, 410);
});

test('any signed-in account may accept an invite; it never lowers a role; old invites are refused', { skip }, async () => {
  const owner = await person('owner');
  const other = await person('coordinator');
  // Sent to one address, accepted by someone signed in with another
  const token = await invite(owner.cookie, unique('typed'), 'crew');
  assert.match(await (await get(`/account/invite?token=${token}`, other.cookie)).text(), new RegExp(`Accept as ${other.email}`));
  assert.equal((await post('/account/invite', { token }, other.cookie)).status, 303);
  assert.equal(await roleOf(other.id), 'coordinator', 'a Crew invite leaves a Coordinator a Coordinator');

  const nobody = await person(null);
  const old = await invite(owner.cookie, unique('old'), 'crew');
  await (await serverPool()).query("UPDATE derby_data.invites SET expires = now() - interval '1 minute' WHERE used IS NULL AND email LIKE 'old-%'");
  assert.equal((await post('/account/invite', { token: old }, nobody.cookie)).status, 410);
  assert.equal(await roleOf(nobody.id), undefined);
});

test('only an Owner invites and changes roles; a race always keeps an Owner', { skip }, async () => {
  const owner = await person('owner');
  const coordinator = await person('coordinator');
  const crew = await person('crew');
  assert.equal((await post('people/invite', { email: unique('x'), role: 'owner' }, coordinator.cookie)).status, 403);
  assert.equal((await post('people/role', { account: String(crew.id), role: 'owner' }, coordinator.cookie)).status, 403);
  assert.equal((await get('people', crew.cookie)).status, 403, 'Crew don\'t see the page');
  const coordinatorView = await (await get('people', coordinator.cookie)).text();
  assert.match(coordinatorView, new RegExp(crew.email));
  assert.doesNotMatch(coordinatorView, /Send invite/, 'Coordinators see who, but change nothing');

  const change = async (path: string, fields: Record<string, string>) => (await post(path, fields, owner.cookie)).headers.get('location');
  assert.equal(await change('people/role', { account: String(crew.id), role: 'coordinator' }), `/${slug}/people?msg=changed`);
  assert.equal(await roleOf(crew.id), 'coordinator');
  assert.equal(await change('people/remove', { account: String(crew.id) }), `/${slug}/people?msg=removed`);
  assert.equal(await roleOf(crew.id), undefined);
  assert.equal(await change('people/remove', { account: String(crew.id) }), `/${slug}/people?msg=missing`);

  // Every Owner but this one gives up the role: the last can't
  const pool = await serverPool();
  await pool.query("DELETE FROM derby_data.race_roles WHERE race_id = $1 AND role = 'owner' AND account_id <> $2", [raceId, owner.id]);
  assert.equal(await change('people/role', { account: String(owner.id), role: 'crew' }), `/${slug}/people?msg=last-owner`);
  assert.equal(await change('people/remove', { account: String(owner.id) }), `/${slug}/people?msg=last-owner`);
  assert.equal(await roleOf(owner.id), 'owner');
  // With a second Owner, the first may step down
  await pool.query("UPDATE derby_data.race_roles SET role = 'owner' WHERE race_id = $1 AND account_id = $2", [raceId, coordinator.id]);
  assert.equal(await change('people/role', { account: String(owner.id), role: 'coordinator' }), `/${slug}/people?msg=changed`);
  // Cancelling an invite
  const second = { cookie: coordinator.cookie };
  const token = await invite(second.cookie, unique('cancel'), 'crew');
  const id = (await pool.query('SELECT invite_id FROM derby_data.invites WHERE token_hash = encode(sha256($1::bytea), \'hex\')', [token])).rows[0]?.invite_id;
  assert.equal((await post('people/revoke', { invite: String(id) }, second.cookie)).headers.get('location'), `/${slug}/people?msg=revoked`);
  assert.equal((await post('/account/invite', { token })).status, 410);
});

/** A device opens the pairing page: its cookie and the code it shows. */
async function newDevice(): Promise<{ cookie: string; code: string }> {
  const res = await get('pair');
  assert.equal(res.status, 200);
  const code = /id="dn-pair-code"[^>]*>([A-Z0-9]{6})</.exec(await res.text())![1]!;
  return { cookie: cookieFrom(res, DEVICE_COOKIE), code };
}

test('a device shows a code; a Coordinator pairs it as a timer; it does only a timer\'s job until unpaired', { skip }, async () => {
  const coordinator = await person('coordinator');
  const device = await newDevice();
  assert.match((await get('pair')).headers.getSetCookie()[0] ?? '', new RegExp(`Path=/${slug}/; HttpOnly`));
  assert.equal((await (await get('pair', device.cookie)).text()).includes(device.code), true, 'the same code until it runs out');
  assert.equal(((await (await get('pair/status', device.cookie)).json()) as { state: string }).state, 'waiting');
  assert.equal((await post('devices/pair', { code: device.code, kind: 'timer', name: 'Lane laptop' }, (await person('crew')).cookie)).status, 403,
    'Crew can\'t pair');
  assert.equal((await post('devices/pair', { code: 'ZZZZZZ', kind: 'timer', name: '' }, coordinator.cookie)).headers.get('location'),
    `/${slug}/devices?msg=no-code`);
  const paired = await post('devices/pair', { code: ` ${device.code.slice(0, 3).toLowerCase()}-${device.code.slice(3)}`, kind: 'timer', name: 'Lane laptop' }, coordinator.cookie);
  assert.equal(paired.headers.get('location'), `/${slug}/devices?msg=paired`);
  assert.deepEqual(await (await get('pair/status', device.cookie)).json(), { ok: true, state: 'paired', kind: 'timer', page: 'timer' });
  assert.match(await (await get('devices', coordinator.cookie)).text(), /Lane laptop<\/td><td>Timer/);

  assert.equal((await get('timer', device.cookie)).status, 200, 'it runs the Browser Timer');
  assert.equal((await get('timer')).status, 403, 'nobody else does');
  const message = (cookie: string) => fetch(new URL('api/actions/timer-message', race.baseUrl), {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams({ message: 'HELLO' }) });
  assert.equal((await message(device.cookie)).status, 200, 'and talks for the timer');
  assert.equal((await message('')).status, 403);
  assert.equal((await get('checkin', device.cookie)).status, 403, 'but does nothing else');
  const add = await fetch(new URL('api/actions/racer.add', race.baseUrl), {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: device.cookie }, body: new URLSearchParams({ firstname: 'A', lastname: 'B', carno: '1' }) });
  assert.equal(add.status, 403);

  const id = /name="device" value="(\d+)"/.exec(await (await get('devices', coordinator.cookie)).text())![1]!;
  assert.equal((await post('devices/unpair', { device: id }, coordinator.cookie)).headers.get('location'), `/${slug}/devices?msg=unpaired`);
  assert.equal((await get('timer', device.cookie)).status, 403, 'unpaired at once');
  assert.match(await (await get('pair', device.cookie)).text(), /Pair this device/);
});

test('a paired display is a screen by its own name; anyone else opening the kiosk is sent to pair', { skip }, async () => {
  const owner = await person('owner');
  const loose = await get('kiosk');
  assert.equal(loose.status, 302);
  assert.equal(loose.headers.get('location'), `/${slug}/pair`);
  assert.equal((await get('api/kiosk/assignment?address=sneaky')).status, 403, 'no screens added from outside');
  assert.equal((await get('kiosk?page=kiosks/welcome.kiosk')).status, 200, 'one display, not a screen, is still public');

  const device = await newDevice();
  await post('devices/pair', { code: device.code, kind: 'display', name: 'Gym projector' }, owner.cookie);
  const opened = await get('kiosk', device.cookie);
  assert.equal(opened.status, 302);
  const location = opened.headers.get('location')!;
  assert.match(location, new RegExp(`^/${slug}/kiosk\\?address=device-\\d+$`));
  const address = new URL(location, origin).searchParams.get('address')!;
  assert.equal((await get(`kiosk?address=someone-else`, device.cookie)).headers.get('location'), location, 'it shows only as itself');
  assert.equal((await get(`kiosk?address=${address}`, device.cookie)).status, 200);
  assert.equal(((await (await get(`api/kiosk/assignment?address=${address}`, device.cookie)).json()) as { name: string }).name, 'Gym projector');
  assert.equal((await get('timer', device.cookie)).status, 403, 'a display isn\'t a timer');

  const db = await race.db();
  const id = address.slice('device-'.length);
  await post('devices/unpair', { device: id }, owner.cookie);
  assert.equal(await withRace({ slug }, async () => await db.value('SELECT COUNT(*) FROM Kiosks WHERE address = :a', { a: address })), 0, 'it leaves the Screens');
});

test('a paired device unused for 30 days is unpaired', { skip }, async () => {
  const owner = await person('owner');
  const device = await newDevice();
  await post('devices/pair', { code: device.code, kind: 'photo', name: 'Photo booth' }, owner.cookie);
  assert.equal(((await (await get('pair/status', device.cookie)).json()) as { page: string }).page, 'mcheckin');
  assert.equal((await get('mcheckin', device.cookie)).status, 200, 'a photo station takes photos at Mobile Check-In');
  await (await serverPool()).query("UPDATE derby_data.devices SET touched = now() - interval '31 days' WHERE name = 'Photo booth' AND race_id = $1", [raceId]);
  assert.equal((await get('mcheckin', device.cookie)).status, 403);
});

test('a QR code\'s token still lets a phone in, with role passwords off', { skip }, async () => {
  const db = await race.db();
  const tok = await withRace({ slug }, async () => await purposeToken(await Settings.load(db), 'finish'));
  assert.equal((await get('finish')).status, 403);
  const opened = await get(`finish?tok=${encodeURIComponent(tok)}`);
  assert.equal(opened.status, 200);
  const session = opened.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  assert.equal((await get('finish', session)).status, 200, 'the session keeps what the token granted');
});
