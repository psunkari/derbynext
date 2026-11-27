// Hosted 30-day data retention (step 6a):
// - race_date on Plan the Race; retention status & one-time 30-day extension on Backups (Owners only)
// - 7-day warning emails to Owners
// - 30-day cleanup deletes media, family sign-ups/codes, and sessions while keeping race results & accounts

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { LogMailer } from '../src/accounts/accounts.ts';
import { hostedAccounts } from '../src/accounts/race-access.ts';
import { runRetentionJob } from '../src/accounts/retention.ts';
import { hosted, raceForSlug, serverPool } from '../src/db/race-db.ts';
import { DATA_SCHEMA } from '../src/db/shared-schema.ts';
import { FAMILIES_TABLE_SQL } from '../src/domain/families.ts';
import { mediaStore } from '../src/media/object-store.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let race: RaceServer;
let slug = '';
let raceId = 0;
let ownerCookie = '';
let coordCookie = '';
let racerid = 0;

// A 2x2 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

async function signInAs(email: string, role: 'owner' | 'coordinator'): Promise<string> {
  const accounts = hostedAccounts();
  const acct = await accounts.findOrCreate(email, email);
  await accounts.grantRole(raceId, acct, role);
  const cookie = await accounts.startSession(acct);
  return `derbynext_account=${cookie}`;
}

before(async () => {
  if (skip) return;
  race = await startRaceServer('derbynext-hosted-retention-');
  slug = new URL(race.baseUrl).pathname.split('/')[1]!;
  raceId = (await raceForSlug(slug))!.id;
  ownerCookie = await signInAs('owner-ret@example.com', 'owner');
  coordCookie = await signInAs('coord-ret@example.com', 'coordinator');

  // Seed a racer + photo + family sign-up + heat result
  const add = await fetch(new URL('api/actions/racer.add', race.baseUrl), {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ firstname: 'Sam', lastname: 'Retention', carno: '77' }),
  });
  const addBody = await add.json() as { racerid?: number };
  const db = await race.db();
  racerid = addBody.racerid ?? Number(await db.value('SELECT MAX(racerid) FROM RegistrationInfo'));

  const form = new FormData();
  form.set('repo', 'head');
  form.set('racerid', String(racerid));
  form.set('photo', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'sam.png');
  const up = await fetch(new URL('api/actions/photo.upload', race.baseUrl), {
    method: 'POST', headers: { cookie: ownerCookie }, body: form,
  });
  assert.equal(up.status, 200);

  await db.exec(FAMILIES_TABLE_SQL);
  await db.run("INSERT INTO DerbyNextFamilyRacers (racerid, family, added) VALUES (:racerid, 'famkey1234567890', '2026-01-01 00:00:00')", { racerid });
  const pool = await serverPool();
  await pool.query(`INSERT INTO ${DATA_SCHEMA}.sessions (key, data, touched) VALUES ($1, '{"family":"famkey1234567890"}', 1)`, [`${slug}:test-sess`]);
});

after(async () => { await race?.close(); });

test('plan.save stores race_date and /api/plan returns it', { skip }, async () => {
  const res = await fetch(new URL('api/actions/plan.save', race.baseUrl), {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      club: 'cub-scouts', event: 'Pinewood Derby', lanes: '4', timer: 'browser',
      groups: 'Lions\nTigers', runs: '1', scoring: 'times', group_trophies: '3', overall_trophies: '3',
      race_date: '2026-03-01',
    }),
  });
  assert.equal(res.status, 200);

  const plan = await (await fetch(new URL('api/plan', race.baseUrl), { headers: { cookie: ownerCookie } })).json() as {
    hosted?: { raceDate?: string };
  };
  assert.equal(plan.hosted?.raceDate, '2026-03-01');
});

test('Backups shows retention schedule and only Owners can extend once', { skip }, async () => {
  const ownerDetails = await (await fetch(new URL('api/setup-details', race.baseUrl), { headers: { cookie: ownerCookie } })).json() as {
    retention?: { raceDate: string; cleanupDate: string | null; extended: boolean; canExtend: boolean };
  };
  assert.equal(ownerDetails.retention?.raceDate, '2026-03-01');
  assert.equal(ownerDetails.retention?.cleanupDate, '2026-03-31');
  assert.equal(ownerDetails.retention?.extended, false);
  assert.equal(ownerDetails.retention?.canExtend, true);

  const coordDetails = await (await fetch(new URL('api/setup-details', race.baseUrl), { headers: { cookie: coordCookie } })).json() as {
    retention?: { canExtend: boolean };
  };
  assert.equal(coordDetails.retention?.canExtend, false);

  // Coordinator cannot extend
  const coordExtend = await fetch(new URL('api/actions/retention.extend', race.baseUrl), {
    method: 'POST', headers: { cookie: coordCookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({}),
  });
  const coordBody = await coordExtend.json() as { ok?: boolean; code?: string };
  assert.equal(coordExtend.ok, false);
  assert.equal(coordBody.code, 'notauthorized');
});

test('retention job warns Owners 7 days before cleanup, respects one-time extension, and cleans personal data only', { skip }, async () => {
  const store = mediaStore(race.dataDir);
  const mailer = new LogMailer();
  const pool = await serverPool();

  const sentForThis = () => mailer.sent.filter((m) => m.subject.includes(slug));

  // 8 days before 2026-03-31 (2026-03-23): no warning, no cleanup
  const r1 = await runRetentionJob({ store, mailer, origin: 'https://derbynext.app', today: '2026-03-23', pool });
  assert.equal(r1.warned.includes(slug), false);
  assert.equal(r1.cleaned.includes(slug), false);
  assert.equal(sentForThis().length, 0);

  // 7 days before 2026-03-31 (2026-03-24): warns Owner once
  const r2 = await runRetentionJob({ store, mailer, origin: 'https://derbynext.app', today: '2026-03-24', pool });
  assert.equal(r2.warned.includes(slug), true);
  assert.equal(sentForThis().length, 1);
  assert.equal(sentForThis()[0]!.to, 'owner-ret@example.com');
  assert.match(sentForThis()[0]!.text, /2026-03-31/);

  // Re-running on 2026-03-25 does not spam
  const r3 = await runRetentionJob({ store, mailer, origin: 'https://derbynext.app', today: '2026-03-25', pool });
  assert.equal(r3.warned.includes(slug), false);
  assert.equal(sentForThis().length, 1);

  // Owner extends once (+30 days -> 2026-04-30)
  const ext = await fetch(new URL('api/actions/retention.extend', race.baseUrl), {
    method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({}),
  });
  assert.equal(ext.status, 200);

  // Extending a second time is refused
  const ext2 = await fetch(new URL('api/actions/retention.extend', race.baseUrl), {
    method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({}),
  });
  assert.equal(ext2.ok, false);

  // On old cleanup date (2026-03-31): NOT cleaned because extended!
  const r4 = await runRetentionJob({ store, mailer, origin: 'https://derbynext.app', today: '2026-03-31', pool });
  assert.equal(r4.cleaned.includes(slug), false);

  // 7 days before 2026-04-30 (2026-04-23): fresh warning email
  const r5 = await runRetentionJob({ store, mailer, origin: 'https://derbynext.app', today: '2026-04-23', pool });
  assert.equal(r5.warned.includes(slug), true);
  assert.equal(sentForThis().length, 2);
  assert.match(sentForThis()[1]!.text, /2026-04-30/);

  // On 2026-04-30: personal data deleted, results & accounts kept
  const r6 = await runRetentionJob({ store, mailer, origin: 'https://derbynext.app', today: '2026-04-30', pool });
  assert.equal(r6.cleaned.includes(slug), true);

  const db = await race.db();
  const racer = await db.one<{ firstname: string; lastname: string; carnumber: number; imagefile: string; carphoto: string }>(
    'SELECT firstname, lastname, carnumber, imagefile, carphoto FROM RegistrationInfo WHERE racerid = :racerid', { racerid },
  );
  assert.equal(racer?.firstname, 'Sam');
  assert.equal(racer?.lastname, 'Retention');
  assert.equal(racer?.carnumber, 77);
  assert.equal(racer?.imagefile, '');
  assert.equal(racer?.carphoto, '');
  assert.equal(await db.value<number>('SELECT COUNT(*) FROM DerbyNextFamilyRacers'), 0);
  assert.equal(Number((await pool.query(`SELECT COUNT(*) AS n FROM ${DATA_SCHEMA}.media WHERE race_id = $1`, [raceId])).rows[0].n), 0);
  assert.equal(Number((await pool.query(`SELECT COUNT(*) AS n FROM ${DATA_SCHEMA}.sessions WHERE key LIKE $1`, [`${slug}:%`])).rows[0].n), 0);
  // Owner account & role still exist
  assert.equal(Number((await pool.query(`SELECT COUNT(*) AS n FROM ${DATA_SCHEMA}.race_roles WHERE race_id = $1`, [raceId])).rows[0].n), 2);
});
