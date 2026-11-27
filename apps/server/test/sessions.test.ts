// Native JSON sessions: persistence, locking, and timecheck formatting.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../src/session/store.ts';
import { iso8601 } from '../src/routes/sessions.ts';

test('session data round-trips as JSON', async () => {
  const store = new SessionStore(':memory:');
  await store.update('sess1', (s) => {
    s.role = 'RaceCoordinator';
    s.permissions = -1;
    s.address = 'kiosk-é😀';
    s['ok-to-vote'] = true;
  });
  const read = store.read('sess1');
  assert.deepEqual(read, {
    role: 'RaceCoordinator',
    permissions: -1,
    address: 'kiosk-é😀',
    'ok-to-vote': true,
  });
  store.close();
});

test('concurrent session updates wait for the lock', async () => {
  const store = new SessionStore(':memory:');
  const order: string[] = [];
  const token = await store.lock('abc');
  const pending = store.update('abc', (s) => {
    order.push('second');
    s.role = 'RaceCoordinator';
  });
  await new Promise((r) => setTimeout(r, 20));
  order.push('first-done');
  store.writeRaw('abc', JSON.stringify({ permissions: -1 }));
  store.unlock('abc', token);
  await pending;
  assert.deepEqual(order, ['first-done', 'second']);
  assert.deepEqual(store.read('abc'), { permissions: -1, role: 'RaceCoordinator' });
  store.close();
});

// Exact PHP date(DATE_ISO8601, 1795057800) outputs per timezone.
const FROZEN_ISO8601: Record<string, string> = {
  UTC: '2026-11-19T03:10:00+0000',
  'America/Los_Angeles': '2026-11-18T19:10:00-0800',
  'Asia/Kolkata': '2026-11-19T08:40:00+0530',
};

test('timecheck is formatted like date(DATE_ISO8601)', () => {
  const t = 1795057800;
  for (const [zone, expected] of Object.entries(FROZEN_ISO8601)) {
    assert.equal(iso8601(t, zone), expected);
  }
});
