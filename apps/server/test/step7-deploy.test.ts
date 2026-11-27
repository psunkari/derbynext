// Step 7 deployment readiness tests:
// - RateLimiter sliding window
// - defaultMailer() selection (LogMailer vs ResendMailer)
// - DERBYNEXT_REQUIRE_IAP=1 gate on /admin
// - ensureSharedSchema() non-destructive migration on existing Postgres data

import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { defaultMailer, LogMailer, ResendMailer, SmtpMailer } from '../src/accounts/accounts.ts';
import { hosted, postgresUrl, serverPool } from '../src/db/race-db.ts';
import { DATA_SCHEMA, ensureSharedSchema, sharedSchemaVersion } from '../src/db/shared-schema.ts';
import { withRace } from '../src/http/race-context.ts';
import { RateLimiter } from '../src/http/rate-limit.ts';
import { preferredUrls } from '../src/http/server-urls.ts';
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

test('defaultMailer picks LogMailer, ResendMailer, or SmtpMailer from env vars', () => {
  const keys = [
    'DERBYNEXT_RESEND_API_KEY',
    'DERBYNEXT_SMTP_HOST',
    'DERBYNEXT_SMTP_PORT',
    'DERBYNEXT_SMTP_SECURE',
    'DERBYNEXT_SMTP_USER',
    'DERBYNEXT_SMTP_PASS',
    'DERBYNEXT_EMAIL_FROM',
  ] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    assert.ok(defaultMailer() instanceof LogMailer);

    process.env.DERBYNEXT_RESEND_API_KEY = 're_test_123';
    assert.ok(defaultMailer() instanceof ResendMailer);

    process.env.DERBYNEXT_SMTP_HOST = 'smtp.ionos.com';
    process.env.DERBYNEXT_SMTP_USER = 'race@example.com';
    process.env.DERBYNEXT_SMTP_PASS = 'secret';
    assert.ok(defaultMailer() instanceof SmtpMailer);

    process.env.DERBYNEXT_SMTP_PORT = 'not-a-port';
    assert.throws(() => defaultMailer(), /Invalid DERBYNEXT_SMTP_PORT/);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('SmtpMailer sends email over SMTP with auth', async () => {
  let received = '';
  let inData = false;
  const server = createServer((socket) => {
    socket.write('220 localhost ESMTP\r\n');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        const idx = buf.indexOf('\r\n');
        if (idx === -1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 2.0.0 OK\r\n');
          } else {
            received += `${line}\n`;
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write('250-localhost\r\n250 AUTH PLAIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM:') || upper.startsWith('RCPT TO:')) {
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const mailer = new SmtpMailer({
      host: '127.0.0.1',
      port,
      secure: false,
      user: 'race@example.com',
      pass: 'secret',
      from: 'DerbyNext <race@example.com>',
    });
    await mailer.send('driver@example.com', 'Sign in to DerbyNext', 'Click here: https://derbynext.app/signin');
    assert.match(received, /From: DerbyNext <race@example\.com>/);
    assert.match(received, /To: driver@example\.com/);
    assert.match(received, /Subject: Sign in to DerbyNext/);
    assert.match(received, /Click here: https:\/\/derbynext\.app\/signin/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('preferredUrls includes DERBYNEXT_PUBLIC_URL and race slug in hosted mode', async () => {
  const keys = ['DERBYNEXT_HOSTED', 'DERBYNEXT_POSTGRES', 'DERBYNEXT_PUBLIC_URL'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.DERBYNEXT_HOSTED = '1';
    process.env.DERBYNEXT_POSTGRES = 'postgres://user:pass@localhost/derbynext';
    process.env.DERBYNEXT_PUBLIC_URL = 'https://derbynext.org/';
    const fakeReq = { url: '/family-signup', headers: { host: 'derbynext.org' } } as unknown as IncomingMessage;
    const urls = await withRace({ slug: 'pack153-2027', id: 1, status: 'approved', maxRacers: 200, maxMediaMb: 500 },
      async () => preferredUrls(fakeReq, '/nonexistent', false));
    assert.deepEqual(urls, ['https://derbynext.org/pack153-2027']);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('hosted readInstallation uses defaultRoles and never grants anonymous admin (-1)', async () => {
  const { readInstallation } = await import('../src/setup/installation.ts');
  const { Permission } = await import('../src/session/permissions.ts');
  const keys = ['DERBYNEXT_HOSTED', 'DERBYNEXT_POSTGRES'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.DERBYNEXT_HOSTED = '1';
    process.env.DERBYNEXT_POSTGRES = 'postgres://user:pass@localhost/derbynext';
    const env = readInstallation({ cwd: '/tmp', configDir: '/nonexistent-hosted-config', timezone: 'UTC' });
    const anon = env.roles.find((r) => r.name === '');
    assert.ok(anon, 'anonymous role exists');
    assert.equal(anon.permissions, Permission.ViewRaceResults);
    assert.equal(anon.permissions & Permission.CheckInRacers, 0);
    assert.equal(anon.permissions & Permission.SetUp, 0);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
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
