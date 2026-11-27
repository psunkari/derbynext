// Security fix plan group 2 (0.3, 0.6, 0.7):
// - 0.6: 32-byte token-salt + HMAC-SHA256 + legacy salt rotation
// - 0.3: settings.list hides token-salt and secrets from unprivileged callers
// - 0.7: X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy, CSP

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Settings } from '../src/db/settings.ts';
import { mobileCheckinToken, purposeToken, validMobileCheckinToken, validPurposeToken } from '../src/session/mobile-checkin-token.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

let race: RaceServer;
let cookie = '';

before(async () => {
  race = await startRaceServer('derbynext-sec2-');
  cookie = await race.coordinator();
});

after(async () => { await race?.close(); });

test('0.6: mobileCheckinToken uses >=32-char salt, HMAC-SHA256, and rotates legacy short salts', async () => {
  const db = await race.db();
  const settings = await Settings.load(db);

  const tok = await mobileCheckinToken(settings, 60);
  const sig = tok.split('.')[1] ?? '';
  assert.equal(sig.length, 22);
  const storedSalt = settings.get('token-salt') ?? '';
  assert.ok(storedSalt.length >= 32, `expected >=32-char salt, got ${storedSalt.length}`);
  assert.equal(await validMobileCheckinToken(settings, tok), true);
  assert.equal(await validPurposeToken(settings, 'finish', tok), false);

  const finishTok = await purposeToken(settings, 'finish', 60);
  assert.equal(await validPurposeToken(settings, 'finish', finishTok), true);
  assert.equal(await validMobileCheckinToken(settings, finishTok), false);

  // Legacy 2-char salt is rotated on read, invalidating old tokens
  await settings.set('token-salt', 'ab');
  const rotatedTok = await mobileCheckinToken(settings, 60);
  assert.ok((settings.get('token-salt') ?? '').length >= 32);
  assert.equal(await validMobileCheckinToken(settings, tok), false);
  assert.equal(await validMobileCheckinToken(settings, rotatedTok), true);
});

test('0.3: settings.list hides token-salt from unprivileged callers', async () => {
  const anon = await (await fetch(new URL('api/queries/settings.list?key=token-salt', race.baseUrl))).json() as {
    settings?: Record<string, string | null>;
  };
  assert.equal(anon.settings?.['token-salt'], undefined);

  const anonAll = await (await fetch(new URL('api/queries/settings.list', race.baseUrl))).json() as {
    settings?: Record<string, string | null>;
  };
  assert.equal(anonAll.settings?.['token-salt'], undefined);

  const coord = await (await fetch(new URL('api/queries/settings.list?key=token-salt', race.baseUrl), {
    headers: { cookie },
  })).json() as { settings?: Record<string, string | null> };
  assert.ok((coord.settings?.['token-salt'] ?? '').length >= 32);
});

test('0.7: responses include security headers and Content-Security-Policy', async () => {
  const res = await fetch(new URL('', race.baseUrl));
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.ok(res.headers.get('permissions-policy'));
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'self'/);
});
