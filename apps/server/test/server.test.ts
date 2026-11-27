// Tests for the standalone DerbyNext HTTP server and its actions API.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { hosted } from '../src/db/race-db.ts';
import { createServer } from '../src/server.ts';

// The server outside any race: hosted, the top of the site serves no race (hosted-races.test.ts)
const skip = hosted() ? 'local only: hosted, requests outside a race are not routed' : false;
import { Registry } from '../src/calls.ts';

const form = 'application/x-www-form-urlencoded';

let server: http.Server;
let base: string;

before(async () => {
  const registry = new Registry().register('action', 'ported.echo', ({ body }) => ({
    ok: true,
    values: { echoed: new URLSearchParams(body.toString('utf8')).get('value') },
  })).register('query', 'ported.boom', () => { throw new Error('kaboom'); });

  ({ server } = createServer({ registry }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => { server.close(); });

test('unknown pages return 404 from Node', { skip }, async () => {
  const res = await fetch(`${base}/nonexistent.php`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('x-derbynext-route'), 'node');
});

test('unrecognized actions answer 404', { skip }, async () => {
  const res = await fetch(`${base}/api/actions/no.such.action`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { ok: false, code: 'unrecognized', message: "There's no action called no.such.action." });
});

test('registered actions are answered, from a form or JSON', { skip }, async () => {
  const viaForm = await fetch(`${base}/api/actions/ported.echo`, {
    method: 'POST', headers: { 'content-type': form }, body: 'action=other&value=hi',
  });
  assert.deepEqual(await viaForm.json(), { ok: true, echoed: 'hi' });
  const viaJson = await fetch(`${base}/api/actions/ported.echo`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'there' }),
  });
  assert.deepEqual(await viaJson.json(), { ok: true, echoed: 'there' });
});

test('a failing handler answers 500', { skip }, async () => {
  const res = await fetch(`${base}/api/queries/ported.boom`);
  assert.equal(res.status, 500);
  const body = await res.json() as { ok: boolean; code: string };
  assert.deepEqual([body.ok, body.code], [false, 'derbynext-error']);
});

test("DerbyNet's action.php address is gone (404)", { skip }, async () => {
  const res = await fetch(`${base}/action.php?query=ported.boom`);
  assert.equal(res.status, 404);
  const post = await fetch(`${base}/action.php`, { method: 'POST', headers: { 'content-type': form }, body: 'action=ported.echo' });
  assert.equal(post.status, 404);
});

test('health reports registered handlers and node stats', { skip }, async () => {
  const res = await fetch(`${base}/_derbynext/health`);
  const h = await res.json() as { ported: string[]; stats: { node: number } };
  assert.deepEqual(h.ported, ['action:ported.echo', 'query:ported.boom']);
  assert.ok(h.stats.node >= 1);
});

test('the old PHP bridge address is gone (404)', { skip }, async () => {
  const res = await fetch(`${base}/derbynext-bridge.php?op=session`);
  assert.equal(res.status, 404);
});
