// Race download (.zip with race.sqlite + photos) and local race import
// (.sqlite or .zip, copying photos into the hosted media store and enforcing caps).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { hosted } from '../src/db/race-db.ts';
import { readZip } from '../src/media/zip.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let srcRace: RaceServer;
let dstRace: RaceServer;
let srcCookie = '';
let dstCookie = '';

// A 2x2 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

before(async () => {
  if (skip) return;
  srcRace = await startRaceServer('derbynext-archive-src-');
  dstRace = await startRaceServer('derbynext-archive-dst-');
  srcCookie = await srcRace.coordinator();
  dstCookie = await dstRace.coordinator();

  const add = await fetch(new URL('api/actions/racer.add', srcRace.baseUrl), {
    method: 'POST',
    headers: { cookie: srcCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ firstname: 'Alex', lastname: 'Archive', carno: '88', carname: 'Comet' }),
  });
  assert.equal(add.status, 200);
  const racerid = Number(await (await srcRace.db()).value('SELECT MAX(racerid) FROM RegistrationInfo'));

  const form = new FormData();
  form.set('repo', 'head');
  form.set('racerid', String(racerid));
  form.set('photo', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'alex.png');
  const up = await fetch(new URL('api/actions/photo.upload', srcRace.baseUrl), {
    method: 'POST', headers: { cookie: srcCookie }, body: form,
  });
  assert.equal(up.status, 200);
});

after(async () => {
  await srcRace?.close();
  await dstRace?.close();
});

test('download produces a .zip with race.sqlite and photos, and import restores both into another hosted race', { skip }, async () => {
  const dl = await fetch(new URL('api/race/download', srcRace.baseUrl), { headers: { cookie: srcCookie } });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/zip');
  const zipBuf = Buffer.from(await dl.arrayBuffer());

  const entries = readZip(zipBuf);
  const sqliteEntry = entries.find((e) => e.name === 'race.sqlite');
  assert.ok(sqliteEntry, 'zip contains race.sqlite');
  const photoEntry = entries.find((e) => e.name.startsWith('racers/') && e.name.endsWith('alex.png'));
  assert.ok(photoEntry, 'zip contains racers/alex.png');

  // Verify race.sqlite opens directly in SQLite and has relative folder names
  const tmp = mkdtempSync(join(tmpdir(), 'derbynext-zip-check-'));
  try {
    const file = join(tmp, 'race.sqlite');
    writeFileSync(file, sqliteEntry.data);
    const sdb = new DatabaseSync(file, { readOnly: true });
    try {
      const racer = sdb.prepare('SELECT firstname, lastname, carnumber, carname FROM RegistrationInfo').get() as
        { firstname: string; lastname: string; carnumber: number; carname: string };
      assert.equal(racer.firstname, 'Alex');
      assert.equal(racer.lastname, 'Archive');
      assert.equal(racer.carnumber, 88);
      assert.equal(racer.carname, 'Comet');
      const photoDir = sdb.prepare("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'photo-directory'").get() as { itemvalue: string };
      assert.equal(photoDir.itemvalue, 'racers');
    } finally {
      sdb.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Import that .zip into dstRace
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(zipBuf)], { type: 'application/zip' }), 'backup.zip');
  const imp = await fetch(new URL('api/race/import', dstRace.baseUrl), {
    method: 'POST', headers: { cookie: dstCookie }, body: form,
  });
  assert.equal(imp.status, 200);
  const impJson = await imp.json() as { ok: boolean; racers: number; photos: number };
  assert.equal(impJson.ok, true);
  assert.equal(impJson.racers, 1);
  assert.ok(impJson.photos >= 1);

  // Verify dstRace has the racer and its photo is served from the store
  const dstDb = await dstRace.db();
  const dstRacer = await dstDb.one<{ racerid: number; firstname: string; imagefile: string }>(
    'SELECT racerid, firstname, imagefile FROM RegistrationInfo',
  );
  assert.equal(dstRacer?.firstname, 'Alex');
  assert.ok(dstRacer?.imagefile);

  const photoRes = await fetch(new URL(`photo/head/racer/${dstRacer!.racerid}/original/0`, dstRace.baseUrl), {
    headers: { cookie: dstCookie },
    redirect: 'manual',
  });
  assert.equal(photoRes.status, 302);
  const signed = photoRes.headers.get('location')!;
  const fetched = await fetch(new URL(signed, dstRace.baseUrl));
  assert.equal(fetched.status, 200);
});
