// TypedDb's async queries and transactions on one SQLite connection: a
// transaction holds the connection across its awaits, so other callers'
// queries wait rather than landing inside it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDb } from '../src/db/typed-db.ts';
import { Settings } from '../src/db/settings.ts';

function fresh(): SqliteDb {
  const db = new SqliteDb(new DatabaseSync(':memory:'));
  db.db.exec('CREATE TABLE t (n INTEGER); CREATE TABLE RaceInfo (raceinfoid INTEGER PRIMARY KEY, itemkey TEXT, itemvalue TEXT)');
  return db;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('transactions started together run one after the other', async () => {
  const db = fresh();
  const order: string[] = [];
  const one = (name: string) => db.transaction(async () => {
    order.push(`${name} begins`);
    await db.run('INSERT INTO t VALUES (1)');
    await tick();
    order.push(`${name} ends`);
  });
  await Promise.all([one('a'), one('b'), one('c')]);
  assert.deepEqual(order, ['a begins', 'a ends', 'b begins', 'b ends', 'c begins', 'c ends']);
  assert.equal(await db.value<number>('SELECT COUNT(*) FROM t'), 3);
});

test("another caller's query waits for a transaction to finish", async () => {
  const db = fresh();
  const other = new SqliteDb(db.db); // another TypedDb on the same connection
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tx = db.transaction(async () => {
    await db.run('INSERT INTO t VALUES (1)');
    await gate;
    await db.run('INSERT INTO t VALUES (2)');
  });
  await tick();
  // From outside the transaction: queued while it holds the connection
  let seen: number | undefined;
  const read = other.value<number>('SELECT COUNT(*) FROM t').then((n) => { seen = n; });
  await tick();
  assert.equal(seen, undefined, 'still waiting');
  release();
  await tx;
  await read;
  assert.equal(seen, 2, 'it sees the whole transaction, after it');
});

test('a transaction that throws leaves nothing; one inside another just runs', async () => {
  const db = fresh();
  await assert.rejects(db.transaction(async () => {
    await db.run('INSERT INTO t VALUES (1)');
    await db.transaction(async () => { await db.run('INSERT INTO t VALUES (2)'); });
    throw new Error('no');
  }), /no/);
  assert.equal(await db.value<number>('SELECT COUNT(*) FROM t'), 0);
  // And the connection is free again
  await db.transaction(async () => { await db.run('INSERT INTO t VALUES (3)'); });
  assert.equal(await db.value<number>('SELECT COUNT(*) FROM t'), 1);
});

test('getOrCreate gives everyone asking at once the same value', async () => {
  const db = fresh();
  let made = 0;
  const values = await Promise.all([1, 2, 3, 4].map(async () =>
    (await Settings.load(db)).getOrCreate('secret', () => `value-${++made}`)));
  assert.deepEqual(new Set(values).size, 1);
  assert.equal(made, 1);
  assert.equal(await db.value<number>("SELECT COUNT(*) FROM RaceInfo WHERE itemkey = 'secret'"), 1);
});
