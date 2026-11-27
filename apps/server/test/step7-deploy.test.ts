// Step 7 deployment readiness tests:
// - RateLimiter sliding window
// - defaultMailer() selection (LogMailer vs ResendMailer)
// - DERBYNEXT_REQUIRE_IAP=1 gate on /admin
// - ensureSharedSchema() non-destructive migration on existing Postgres data

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultMailer, LogMailer, ResendMailer } from '../src/accounts/accounts.ts';
import { hosted, postgresUrl, serverPool } from '../src/db/race-db.ts';
import { DATA_SCHEMA, ensureSharedSchema, sharedSchemaVersion } from '../src/db/shared-schema.ts';
import { RateLimiter } from '../src/http/rate-limit.ts';
import { startRaceServer } from './race-server.ts';

test('RateLimiter allows up to max per window and resets after windowMs', () => {
  const rl = new RateLimiter();
  const t0 = 1_000_000;
  assert.equal(rl.allow('link', '1.2.3.4', 2, 60_000, t0).ok, true);
  assert.equal(rl.allow('link', '1.2.3.4', 2, 60_000, t0 + 1000).ok, true);
  const blocked = rl.allow('link', '1.2.3.4', 2, 60_000, t0 + 2000);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSec >= 58);
  // Separate key is independent
  assert.equal(rl.allow('link', '5.6.7.8', 2, 60_000, t0 + 2000).ok, true);
  // Resets after windowMs
  assert.equal(rl.allow('link', '1.2.3.4', 2, 60_000, t0 + 60_000).ok, true);
});

test('defaultMailer picks LogMailer without key and ResendMailer with DERBYNEXT_RESEND_API_KEY', () => {
  const prev = process.env.DERBYNEXT_RESEND_API_KEY;
  try {
    delete process.env.DERBYNEXT_RESEND_API_KEY;
    assert.ok(defaultMailer() instanceof LogMailer);
    process.env.DERBYNEXT_RESEND_API_KEY = 're_test_123';
    assert.ok(defaultMailer() instanceof ResendMailer);
  } finally {
    if (prev === undefined) delete process.env.DERBYNEXT_RESEND_API_KEY;
    else process.env.DERBYNEXT_RESEND_API_KEY = prev;
  }
});

const skipHosted = hosted() && postgresUrl() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

test('DERBYNEXT_REQUIRE_IAP=1 blocks /admin without IAP headers', { skip: skipHosted }, async () => {
  const race = await startRaceServer('derbynext-iap-');
  const prev = process.env.DERBYNEXT_REQUIRE_IAP;
  try {
    process.env.DERBYNEXT_REQUIRE_IAP = '1';
    const origin = new URL(race.baseUrl).origin;
    const res = await fetch(new URL('/admin', origin), { redirect: 'manual' });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /Cloud IAP/);
  } finally {
    if (prev === undefined) delete process.env.DERBYNEXT_REQUIRE_IAP;
    else process.env.DERBYNEXT_REQUIRE_IAP = prev;
    await race.close();
  }
});

test('ensureSharedSchema migrates an older meta version without dropping existing data', { skip: skipHosted }, async () => {
  const pool = await serverPool();
  const client = await pool.connect();
  try {
    await ensureSharedSchema(client);
    // Simulate an older meta version
    await client.query(`UPDATE ${DATA_SCHEMA}.meta SET version = 'older-v8'`);
    const beforeCount = Number((await client.query(`SELECT COUNT(*) AS n FROM ${DATA_SCHEMA}.races`)).rows[0].n);

    await ensureSharedSchema(client);

    const have = (await client.query(`SELECT version FROM ${DATA_SCHEMA}.meta`)).rows[0]?.version;
    assert.equal(have, sharedSchemaVersion());
    const afterCount = Number((await client.query(`SELECT COUNT(*) AS n FROM ${DATA_SCHEMA}.races`)).rows[0].n);
    assert.equal(afterCount, beforeCount);
  } finally {
    client.release();
  }
});
