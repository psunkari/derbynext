// Accounts in the hosted version (DERBYNEXT_HOSTED=1 with DERBYNEXT_POSTGRES):
// signing in by an emailed link and with Google (against a stand-in Google),
// staying signed in, and what a person's role at a race lets them do there.

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { ACCOUNT_COOKIE } from '../src/accounts/accounts.ts';
import { hostedAccounts } from '../src/accounts/race-access.ts';
import { hosted, raceIdForSlug, serverPool } from '../src/db/race-db.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let race: RaceServer;
let origin = '';
let slug = '';
let raceId = 0;

before(async () => {
  if (skip) return;
  race = await startRaceServer('derbynext-accounts-');
  origin = new URL(race.baseUrl).origin;
  slug = new URL(race.baseUrl).pathname.split('/')[1]!;
  raceId = (await raceIdForSlug(slug))!;
});
after(async () => { await race?.close(); await google?.close(); });

const unique = (name: string) => `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;
const form = (fields: Record<string, string>) => ({
  method: 'POST', redirect: 'manual' as const,
  headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
});
const cookieFrom = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0] ?? '';

/** Asks for a sign-in link and returns its token, from the email the server "sent". */
async function linkFor(email: string, next = ''): Promise<string> {
  const sent = hostedAccounts().mailer as unknown as { sent: { to: string; text: string }[] };
  const before = sent.sent.length;
  const res = await fetch(new URL('/account/link', origin), form({ email, next }));
  assert.equal(res.status, 200);
  const mail = sent.sent.slice(before).find((m) => m.to === email);
  assert.ok(mail, 'an email went out');
  return new URL(/https?:\/\/\S+/.exec(mail.text)![0]).searchParams.get('token')!;
}

async function signIn(email: string, next = ''): Promise<{ cookie: string; location: string }> {
  const res = await fetch(new URL('/account/signin', origin), form({ token: await linkFor(email, next) }));
  assert.equal(res.status, 303);
  return { cookie: cookieFrom(res, ACCOUNT_COOKIE), location: res.headers.get('location') ?? '' };
}

test('a sign-in link signs in once, after a button; scanners opening it use nothing', { skip }, async () => {
  const email = unique('once');
  const token = await linkFor(email, `/${slug}/checkin`);
  // Opening the link (as a mail scanner would) only asks
  const look = await fetch(new URL(`/account/signin?token=${token}`, origin));
  assert.equal(look.status, 200);
  assert.match(await look.text(), new RegExp(`Sign in as <strong>${email}`));
  assert.equal(cookieFrom(look, ACCOUNT_COOKIE), '');
  const used = await fetch(new URL('/account/signin', origin), form({ token }));
  assert.equal(used.status, 303);
  assert.equal(used.headers.get('location'), `/${slug}/checkin`, 'on to where they were going');
  const cookie = used.headers.getSetCookie().find((c) => c.startsWith(`${ACCOUNT_COOKIE}=`))!;
  assert.match(cookie, /Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000/);
  // Once only
  assert.equal((await fetch(new URL('/account/signin', origin), form({ token }))).status, 410);
  assert.equal((await fetch(new URL(`/account/signin?token=${token}`, origin))).status, 410);
});

test('an old link is refused, and a link only goes on to this site', { skip }, async () => {
  const token = await linkFor(unique('old'));
  await (await serverPool()).query("UPDATE derby_data.sign_in_links SET expires = now() - interval '1 minute' WHERE used IS NULL AND email LIKE 'old-%'");
  assert.equal((await fetch(new URL('/account/signin', origin), form({ token }))).status, 410);
  for (const next of ['//evil.example/x', 'https://evil.example/', '/\\evil.example']) {
    assert.equal((await signIn(unique('next'), next)).location, '/account', next);
  }
});

test("the Owner runs the race; someone with no role gets the public view and is told so; role passwords are off", { skip }, async () => {
  const ownerEmail = unique('owner');
  const accounts = hostedAccounts();
  await accounts.grantRole(raceId, await accounts.findOrCreate(ownerEmail), 'owner');
  const owner = await signIn(ownerEmail);
  const nobody = await signIn(unique('nobody'));
  const add = (cookie: string, lastname: string) => fetch(new URL('api/actions/racer.add', race.baseUrl),
    { ...form({ firstname: 'A', lastname, carno: '7' }), headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal((await add(owner.cookie, 'ByOwner')).status, 200, 'the Owner can add racers');
  assert.equal((await add(nobody.cookie, 'ByNobody')).status, 403, 'no role: no racers');
  const page = await (await fetch(new URL('./', race.baseUrl), { headers: { cookie: nobody.cookie } })).text();
  assert.match(page, /you have no role at this race/);
  const ownerPage = await (await fetch(new URL('./', race.baseUrl), { headers: { cookie: owner.cookie } })).text();
  assert.match(ownerPage, /· Owner/);
  assert.match(await (await fetch(new URL('/account', origin), { headers: { cookie: owner.cookie } })).text(),
    new RegExp(`<a href="/${slug}/">${slug}</a> — Owner`), 'the account lists its races');

  const saved = process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
  delete process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS;
  try {
    const login = await fetch(new URL('api/actions/role.login', race.baseUrl), form({ name: 'RaceCoordinator', password: 'doyourbest' }));
    assert.ok(login.status >= 400);
    assert.equal(((await login.json()) as { code: string }).code, 'hosted');
    const json = await fetch(new URL('api/auth/login', race.baseUrl), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'RaceCoordinator', password: 'doyourbest' }) });
    assert.equal(json.status, 403);
    const loginPage = await fetch(new URL('login', race.baseUrl), { redirect: 'manual' });
    assert.equal(loginPage.status, 302);
    assert.equal(loginPage.headers.get('location'), `/account?next=${encodeURIComponent(`/${slug}/`)}`);
  } finally {
    if (saved !== undefined) process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS = saved;
  }
});

test('signing out everywhere ends every browser; 30 days without a visit ends one', { skip }, async () => {
  const email = unique('many');
  const one = await signIn(email);
  const two = await signIn(email);
  const signedIn = async (cookie: string) => /Signed in as/.test(await (await fetch(new URL('/account', origin), { headers: { cookie } })).text());
  assert.ok(await signedIn(one.cookie) && await signedIn(two.cookie));
  await fetch(new URL('/account/signout-all', origin), { ...form({}), headers: { cookie: one.cookie } });
  assert.ok(!await signedIn(one.cookie) && !await signedIn(two.cookie));

  const idle = await signIn(unique('idle'));
  await (await serverPool()).query(`UPDATE derby_data.account_sessions SET touched = now() - interval '31 days'
    WHERE account_id = (SELECT account_id FROM derby_data.accounts WHERE email LIKE 'idle-%' ORDER BY account_id DESC LIMIT 1)`);
  assert.ok(!await signedIn(idle.cookie));
});

// A stand-in for Google: its keys, and a token endpoint that hands out ID tokens
let google: http.Server | undefined;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
let nextClaims: Record<string, unknown> = {};

async function startGoogle(): Promise<string> {
  google = http.createServer((req, res) => {
    if (req.url === '/keys') {
      res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] }));
      return;
    }
    if (req.url === '/token' && req.method === 'POST') {
      const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify(nextClaims)).toString('base64url');
      const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
      res.end(JSON.stringify({ id_token: `${head}.${body}.${sig}` }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => google!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
}

test('signing in with Google: a good ID token signs in; one for another app, or unverified, is refused', { skip }, async () => {
  const at = await startGoogle();
  Object.assign(process.env, {
    DERBYNEXT_GOOGLE_CLIENT_ID: 'derbynext-test', DERBYNEXT_GOOGLE_CLIENT_SECRET: 'secret',
    DERBYNEXT_GOOGLE_AUTH_URL: `${at}/auth`, DERBYNEXT_GOOGLE_TOKEN_URL: `${at}/token`, DERBYNEXT_GOOGLE_JWKS_URL: `${at}/keys`,
    DERBYNEXT_GOOGLE_ISSUER: 'https://accounts.google.test',
  });
  const attempt = async (claims: (nonce: string) => Record<string, unknown>) => {
    const start = await fetch(new URL(`/account/google?next=${encodeURIComponent(`/${slug}/`)}`, origin), { redirect: 'manual' });
    assert.equal(start.status, 302);
    const to = new URL(start.headers.get('location')!);
    assert.equal(to.origin + to.pathname, `${at}/auth`);
    assert.equal(to.searchParams.get('client_id'), 'derbynext-test');
    assert.equal(to.searchParams.get('redirect_uri'), `${origin}/account/google/callback`);
    nextClaims = claims(to.searchParams.get('nonce')!);
    return await fetch(new URL(`/account/google/callback?code=c&state=${to.searchParams.get('state')}`, origin),
      { redirect: 'manual', headers: { cookie: cookieFrom(start, 'derbynext_google') } });
  };
  const email = unique('google');
  const good = (nonce: string) => ({ iss: 'https://accounts.google.test', aud: 'derbynext-test', sub: `g-${email}`, email,
    email_verified: true, name: 'Gee Person', nonce, exp: Math.floor(Date.now() / 1000) + 600 });
  try {
    const ok = await attempt(good);
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), `/${slug}/`);
    const cookie = cookieFrom(ok, ACCOUNT_COOKIE);
    assert.match(await (await fetch(new URL('/account', origin), { headers: { cookie } })).text(), /Gee Person/);
    assert.equal((await attempt((n) => ({ ...good(n), aud: 'someone-else' }))).status, 400);
    assert.equal((await attempt((n) => ({ ...good(n), email_verified: false }))).status, 400);
    assert.equal((await attempt((n) => ({ ...good(n), nonce: `${n}x` }))).status, 400);
    assert.equal((await attempt((n) => ({ ...good(n), iss: 'https://elsewhere.test' }))).status, 400);
    // A callback without the browser's own state is refused
    assert.equal((await fetch(new URL('/account/google/callback?code=c&state=forged', origin), { redirect: 'manual' })).status, 400);
  } finally {
    for (const k of ['CLIENT_ID', 'CLIENT_SECRET', 'AUTH_URL', 'TOKEN_URL', 'JWKS_URL', 'ISSUER']) delete process.env[`DERBYNEXT_GOOGLE_${k}`];
  }
});
