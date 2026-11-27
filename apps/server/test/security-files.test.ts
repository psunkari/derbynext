// Files and paths a request can name stay where they belong: snapshot
// restores, setting-named photos, new race folders, printed documents.
// (Fix plan, phase 0: 0.1, 0.2, 0.4, 0.5.)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRaceServer } from './race-server.ts';
import type { RaceServer } from './race-server.ts';

let race: RaceServer;
let workDir = '';
let dataDir = '';
let database = '';
let baseUrl = '';

before(async () => {
  race = await startRaceServer('derbynext-security-');
  ({ workDir, dataDir, database, baseUrl } = race);
});

after(async () => {
  await race?.close();
});

const coordinator = (): Promise<string> => race.coordinator();

function putSnapshot(cookie: string, snapshot: unknown): Promise<Response> {
  const form = new FormData();
  form.set('snapshot', new Blob([JSON.stringify(snapshot)], { type: 'application/json' }), 'snapshot.json');
  return fetch(new URL('api/actions/snapshot.put', baseUrl), { method: 'POST', headers: { cookie }, body: form });
}

const hasAwards = async (): Promise<boolean> => await (await race.db()).tableExists('Awards');

test('0.1 snapshot.put refuses SQL in column names, list or object', async () => {
  const cookie = await coordinator();
  const evil = { table: 'Awards', 'high-water': 0, missing: [], rows: [{ 'x"); DROP TABLE Awards;--': 'x' }] };
  for (const payload of [[evil], { 0: evil }]) {
    const res = await putSnapshot(cookie, payload);
    assert.equal(res.status, 400, JSON.stringify(payload));
    assert.ok(await hasAwards(), 'Awards survives');
  }
});

test('0.1 snapshot.put refuses photo names that leave the photo folder', async () => {
  const cookie = await coordinator();
  for (const name of ['../../evil', '../evil.jpg', '/tmp/evil.jpg', '..', 'a/b.jpg', 'a\\b.jpg']) {
    const photo = [{ racerid: 1, imagefile: { basename: name, displayed: '00' } }];
    const res = await putSnapshot(cookie, photo);
    assert.equal(res.status, 400, name);
    const objectForm = await putSnapshot(cookie, { racer: photo[0] });
    assert.equal(objectForm.status, 400, `${name} (object)`);
  }
  assert.ok(!existsSync(join(workDir, 'evil')) && !existsSync(join(dataDir, 'evil')));
});

test('0.1 a real snapshot still restores', async () => {
  const cookie = await coordinator();
  const got = await fetch(new URL('api/queries/snapshot.get', baseUrl), { headers: { cookie } });
  assert.equal(got.status, 200);
  const res = await putSnapshot(cookie, JSON.parse(await got.text()));
  assert.equal(res.status, 200, await res.clone().text());
});


const exec = async (sql: string): Promise<void> => await race.exec(sql);

test('0.2 /photo/info no longer serves the file a setting names', async () => {
  const secret = join(workDir, 'secret.txt');
  writeFileSync(secret, 'the coordinator password is hunter2');
  await exec(`INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('timer-log', '${secret}')`);
  for (const path of ['photo/info/timer-log/x/y', 'photo/info/no-such-key/1/local/derbynet.sqlite3',
    'photo/info/no-such-key/1/print/docs/racer/license/yellow_racing_car.png']) {
    const res = await fetch(new URL(path, baseUrl));
    assert.equal(res.status, 404, path);
    assert.ok(!(await res.text()).includes('hunter2'));
  }
});

test("0.2 a racer's photo is served only from the photo folder", async () => {
  const secret = join(workDir, 'secret.jpg');
  writeFileSync(secret, 'not a photo');
  await exec(`INSERT INTO RegistrationInfo (racerid, carnumber, lastname, firstname, classid, rankid, partitionid, imagefile)
        VALUES (900, 900, 'Outside', 'Photo', 1, 1, 1, '${secret}')`);
  const res = await fetch(new URL('photo/head/racer/900/1', baseUrl));
  assert.equal(res.status, 404);
  assert.ok(!(await res.text()).includes('not a photo'));
});

function setupAction(cookie: string, fields: Record<string, string>): Promise<Response> {
  return fetch(new URL('api/actions/setup.nodata', baseUrl), {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
}

test('0.4 setup refuses race folders outside the races folder', async () => {
  const cookie = await coordinator();
  for (const name of ['../x', '../../x', '..', '.hidden', 'a/b', 'a\\b', 'x\u0000y']) {
    const res = await setupAction(cookie, { 'ez-new': name });
    const body = await res.json() as { ok: boolean; code?: string };
    assert.equal(body.ok, false, name);
  }
  assert.ok(!existsSync(join(dataDir, 'x')) && !existsSync(join(workDir, 'x')));
  for (const relpath of ['../config', '../../', '2026/../../config', '/etc']) {
    const body = await (await setupAction(cookie, { 'ez-old': relpath })).json() as { ok: boolean };
    assert.equal(body.ok, false, relpath);
  }
});

test("0.4 race folders and databases aren't writable by everyone", async () => {
  const { makeRaceFolder } = await import('../src/routes/setup.ts');
  const folder = join(workDir, 'made', 'Spring Derby');
  const made = makeRaceFolder(folder);
  assert.ok(!('code' in made));
  for (const dir of [folder, join(folder, 'racers'), join(folder, 'cars')]) {
    assert.equal(statSync(dir).mode & 0o022, 0, dir);
  }
  assert.equal(statSync(database).mode & 0o022, 0, database);
});

test('0.5 /render-document needs a printing permission', async () => {
  for (const path of ['render-document/racer/CheckInCardDocument', 'render-document/racer/CheckInCardDocument?walkins=100000000',
    'render-document/summary/ScheduleDocument']) {
    const res = await fetch(new URL(path, baseUrl));
    assert.equal(res.status, 403, path);
  }
  const cookie = await coordinator();
  const res = await fetch(new URL('render-document/racer/CheckInCardDocument?ids=', baseUrl), { headers: { cookie } });
  assert.notEqual(res.status, 403);
});

test('0.5 printing clamps blanks and takes photos only from the photo folders', async () => {
  const { MAX_BLANKS } = await import('../src/printables/document.ts');
  const { RecordingSurface } = await import('../src/printables/recording-surface.ts');
  const { render, sampleRace, website } = await import('../../../scripts/tools/print-sample-race.ts');
  const root = mkdtempSync(join(tmpdir(), 'derbynext-security-print-'));
  try {
    const db = sampleRace(root);
    for (const walkins of ['100000000', '100000000p', '-5']) {
      const surface = new RecordingSurface();
      const result = await render(db, surface, 'racer', 'CheckInCardDocument', { ids: '', walkins });
      assert.ok('pdf' in result);
      const cards = surface.pages.flatMap((p) => p.events).filter((e) => e.kind === 'text' && e.text === 'Walk-in').length;
      assert.ok(cards <= MAX_BLANKS, `${walkins}: ${cards}`);
    }
    const stickers = new RecordingSurface();
    await render(db, stickers, 'racer', 'CarSticker', { ids: '1', options: JSON.stringify({ sheet: 'plain', skip: 1e9 }) });
    assert.ok(stickers.pages.length <= 20, `${stickers.pages.length} pages`);

    // A racer whose photo is a real picture, but outside the photo folders
    const outside = join(root, 'outside.jpg');
    copyFileSync(join(website, 'print/docs/racer/license-Awana/awana-clubs-logo-color.jpg'), outside);
    db.exec(`UPDATE RegistrationInfo SET imagefile = '${outside}' WHERE racerid = 1`);
    const license = new RecordingSurface();
    const result = await render(db, license, 'racer', 'DriversLicenseDocument', { ids: '1' });
    assert.ok('pdf' in result);
    assert.ok(!license.pages.flatMap((p) => p.events).some((e) => e.kind === 'image'), 'no photo embedded');
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
