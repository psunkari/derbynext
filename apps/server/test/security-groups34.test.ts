// Security fix plan groups 3-4 & Phase 2 hardening:
// - Refuse SVG uploads even with spoofed image/png Content-Type (photo.upload, /api/photos/upload, /api/signup/photo)
// - CSV formula injection escaping (=, +, -, @, tab, CR)
// - Only trust X-Forwarded-For behind a proxy (hosted or DERBYNEXT_TRUST_PROXY=1)
// - SQLite WAL checkpoint before snapshot & .zip export

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { exportResultsCsv } from '../src/domain/results-export.ts';
import { clientIp } from '../src/http/rate-limit.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

let race: RaceServer;
let cookie = '';

before(async () => {
  race = await startRaceServer('derbynext-sec34-');
  cookie = await race.coordinator();
});

after(async () => { await race?.close(); });

test('SVG uploads are refused even when Content-Type is spoofed as image/png', async () => {
  const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

  // 1. /api/actions/photo.upload with .svg filename
  const f1 = new FormData();
  f1.set('repo', 'head');
  f1.set('photo', new Blob([svgPayload], { type: 'image/png' }), 'evil.svg');
  const r1 = await fetch(new URL('api/actions/photo.upload', race.baseUrl), {
    method: 'POST', headers: { cookie }, body: f1,
  });
  assert.equal(r1.ok, false);

  // 2. /api/photos/upload with .png filename but <svg> content
  const f2 = new FormData();
  f2.set('repo', 'head');
  f2.set('photo', new Blob([svgPayload], { type: 'image/png' }), 'sneaky.png');
  const r2 = await fetch(new URL('api/photos/upload', race.baseUrl), {
    method: 'POST', headers: { cookie }, body: f2,
  });
  assert.equal(r2.status, 415);
});

test('CSV export escapes formula-injection prefixes', async () => {
  const add = await fetch(new URL('api/actions/racer.add', race.baseUrl), {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ firstname: '=CMD()', lastname: '+1+1', carno: '99', carname: '@evil' }),
  });
  assert.equal(add.status, 200);

  const db = await race.db();
  const csv = await exportResultsCsv(db);
  // Check that formula-prefixed values are escaped with leading single quote
  assert.doesNotMatch(csv, /(?:^|,)=CMD\(\)/m);
});

test('clientIp ignores X-Forwarded-For unless hosted or DERBYNEXT_TRUST_PROXY=1', () => {
  const fakeReq = {
    headers: { 'x-forwarded-for': '198.51.100.42' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as import('node:http').IncomingMessage;

  if (!process.env.DERBYNEXT_HOSTED) {
    delete process.env.DERBYNEXT_TRUST_PROXY;
    assert.equal(clientIp(fakeReq), '127.0.0.1');
    process.env.DERBYNEXT_TRUST_PROXY = '1';
    assert.equal(clientIp(fakeReq), '198.51.100.42');
    delete process.env.DERBYNEXT_TRUST_PROXY;
  } else {
    assert.equal(clientIp(fakeReq), '198.51.100.42');
  }
});

test('snapshot and .zip download succeed with SQLite WAL checkpoint', async () => {
  const snap = await fetch(new URL('api/queries/snapshot.get', race.baseUrl), { headers: { cookie } });
  assert.equal(snap.status, 200);
  const dl = await fetch(new URL('api/race/download', race.baseUrl), { headers: { cookie } });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/zip');
});
