// Unit tests for http/router.ts, call input fields (calls/define.ts) and replies (http/call-adapter.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { replyFor } from '../src/http/call-adapter.ts';
import { JsonFloat } from '../src/http/derbynet-json.ts';
import { Router, sendJson } from '../src/http/router.ts';
import { fail, ok } from '../src/http/typed-handler.ts';

test('call input fields read their text', async () => {
  const { field, readInput, Refusal } = await import('../src/calls/define.ts');
  const values = new Map([['name', 'Alice'], ['heat', '3'], ['flag', '0'], ['yes', '1'], ['order', 'car']]);
  const input = readInput({
    name: field.text(), heat: field.int(1), missing: field.optInt(), flag: field.bool(true), yes: field.bool(false),
    order: field.oneOf(['name', 'car']),
  }, (k) => values.get(k));
  assert.deepEqual(input, { name: 'Alice', heat: 3, missing: undefined, flag: false, yes: true, order: 'car' });
  assert.throws(() => readInput({ racer: field.id() }, () => undefined), Refusal);
  assert.throws(() => readInput({ heat: field.int(1) }, () => 'three'), Refusal);
  assert.throws(() => readInput({ order: field.oneOf(['name', 'car']) }, () => 'sideways'), Refusal);
});

test('replyFor turns a TypedResult into a reply, with values as they are', () => {
  assert.deepEqual(replyFor(ok({ racerid: '7', time: new JsonFloat(2.5), name: 'Ann', none: {}, map: new Map([['a', '1']]) })), {
    ok: true,
    values: { racerid: '7', time: 2.5, name: 'Ann', none: {}, map: { a: '1' } },
  });
  assert.deepEqual(replyFor(fail(403, 'notauthorized', 'Not authorized -- please see race coordinator.')), {
    ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator.', values: {},
  });
  assert.deepEqual(replyFor(fail(400, 'notunique', 'Need id', { reload: true })), {
    ok: false, code: 'notunique', message: 'Need id', values: { reload: true },
  });
});

test('Router dispatches middleware and routes', async () => {
  const router = new Router();
  const order: string[] = [];
  router.use(async (_ctx, next) => {
    order.push('mw-before');
    await next();
    order.push('mw-after');
  });
  router.get('/ping', ({ res }) => {
    order.push('ping');
    sendJson(res, 200, { pong: true });
  });

  const server = http.createServer((req, res) => {
    void router.dispatch(req, res, ({ res: r }) => sendJson(r, 404, { error: 'not-found' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/ping`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { pong: true });
    assert.deepEqual(order, ['mw-before', 'ping', 'mw-after']);

    const miss = await fetch(`http://127.0.0.1:${port}/nope`);
    assert.equal(miss.status, 404);
  } finally {
    server.close();
  }
});
