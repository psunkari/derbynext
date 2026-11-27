// A hosted race's photos (DERBYNEXT_HOSTED=1 with DERBYNEXT_POSTGRES): kept in
// the media store, not on the server's disk; served by short-lived signed
// links; printed from the store; counted against the race's media cap.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { forgetSlug, hosted, serverPool } from '../src/db/race-db.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let race: RaceServer;
let slug = '';
let cookie = '';
let racerid = 0;

// A 2x2 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

before(async () => {
  if (skip) return;
  race = await startRaceServer('derbynext-hosted-media-');
  slug = new URL(race.baseUrl).pathname.split('/')[1]!;
  cookie = await race.coordinator();
  const added = await act('racer.add', { firstname: 'Pat', lastname: 'Photo', carno: '42' });
  racerid = Number(((await added.json()) as { racerid?: number; 'new-row'?: { racerid: number } }).racerid ?? 0);
  if (!racerid) racerid = Number(await (await race.db()).value('SELECT MAX(racerid) FROM RegistrationInfo'));
});
after(async () => { await race?.close(); });

function act(name: string, fields: Record<string, string>): Promise<Response> {
  return fetch(new URL(`api/actions/${name}`, race.baseUrl), {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
}

function upload(data: Buffer, name: string, extra: Record<string, string> = {}): Promise<Response> {
  const form = new FormData();
  form.set('repo', 'head');
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  form.set('photo', new Blob([new Uint8Array(data)], { type: 'image/png' }), name);
  return fetch(new URL('api/actions/photo.upload', race.baseUrl), { method: 'POST', headers: { cookie }, body: form });
}

const raceId = async () => Number((await (await serverPool()).query('SELECT race_id FROM derby_data.races WHERE slug = $1', [slug])).rows[0].race_id);

test("a photo is kept in the media store, not on the server's disk, and served by a signed link", { skip }, async () => {
  const up = await upload(PNG, 'pat.png', { racerid: String(racerid) });
  assert.equal(up.status, 200, await up.clone().text());
  const reply = (await up.json()) as { uploaded: string; 'photo-url': string };
  assert.equal(reply.uploaded, 'pat.png');

  const rows = (await (await serverPool()).query('SELECT path, size FROM derby_data.media WHERE race_id = $1 ORDER BY path', [await raceId()])).rows;
  assert.deepEqual(rows, [{ path: 'racers/pat.png', size: PNG.length }]);
  assert.ok(!existsSync(join(race.dataDir, 'hosted', slug, 'racers', 'pat.png')), 'not on the disk');

  const photo = await fetch(new URL(reply['photo-url'], race.baseUrl), { headers: { cookie }, redirect: 'manual' });
  assert.equal(photo.status, 302);
  assert.match(photo.headers.get('cache-control') ?? '', /^private, max-age=600$/);
  const link = new URL(photo.headers.get('location')!);
  assert.match(link.pathname, new RegExp(`^/_derbynext/media/races/${await raceId()}/racers/pat\\.png$`));
  const got = await fetch(link);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);
  link.searchParams.set('sig', 'x' + link.searchParams.get('sig')!.slice(1));
  assert.equal((await fetch(link)).status, 403, 'a changed link is refused');
});

test('printing a license draws the photo from the store', { skip }, async () => {
  const pdf = (photo: boolean) => fetch(new URL(`render-document/racer/DriversLicenseDocument?ids=${racerid}&options=${
    encodeURIComponent(JSON.stringify({ use_photo: photo }))}`, race.baseUrl), { headers: { cookie } });
  const withPhoto = Buffer.from(await (await pdf(true)).arrayBuffer()).toString('latin1');
  const without = Buffer.from(await (await pdf(false)).arrayBuffer()).toString('latin1');
  assert.match(withPhoto, /^%PDF/);
  assert.match(withPhoto, /\/Subtype \/Image/, 'the photo is in the PDF');
  assert.doesNotMatch(without, /\/Subtype \/Image/);
});

test('uploads past the media cap are refused; the photos page reports the photos', { skip }, async () => {
  await (await serverPool()).query('UPDATE derby_data.races SET max_media_mb = 1 WHERE slug = $1', [slug]);
  forgetSlug(slug);
  try {
    const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    const refused = await upload(big, 'big.png');
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as { code: string; message: string };
    assert.equal(body.code, 'media-cap');
    assert.match(body.message, /limit \(1 MB\)/);
    assert.equal(((await (await serverPool()).query("SELECT COUNT(*) AS n FROM derby_data.media WHERE path LIKE '%big%'")).rows[0]).n, 0);
    assert.equal((await upload(PNG, 'small.png')).status, 200, 'small ones still fit');
  } finally {
    await (await serverPool()).query('UPDATE derby_data.races SET max_media_mb = 2048 WHERE slug = $1', [slug]);
    forgetSlug(slug);
  }
  const library = (await (await fetch(new URL('api/photos?repo=head', race.baseUrl), { headers: { cookie } })).json()) as { photos: { name: string }[] };
  assert.deepEqual(library.photos.map((p) => p.name).sort(), ['pat.png', 'small.png']);
});

test('replay videos go to the media store too', { skip }, async () => {
  const form = new FormData();
  form.set('video', new Blob([new Uint8Array(Buffer.from('webm bytes'))], { type: 'video/webm' }), 'Heat 1.webm');
  const up = await fetch(new URL('api/actions/video.upload', race.baseUrl), { method: 'POST', headers: { cookie }, body: form });
  assert.equal(up.status, 200, await up.clone().text());
  const rows = (await (await serverPool()).query("SELECT size FROM derby_data.media WHERE race_id = $1 AND path = 'videos/Heat 1.webm'", [await raceId()])).rows;
  assert.deepEqual(rows, [{ size: 10 }]);
  assert.ok(!existsSync(join(race.dataDir, 'hosted', slug, 'videos', 'Heat 1.webm')));
});

test('Backups shows the room used; deleting the race deletes its media', { skip }, async () => {
  const details = (await (await fetch(new URL('api/setup-details', race.baseUrl), { headers: { cookie } })).json()) as
    { media: { bytes: number; capBytes: number } };
  assert.ok(details.media.bytes >= PNG.length * 2 + 10, 'photos and the video count');
  assert.equal(details.media.capBytes, 2048 * 1048576);

  const id = await raceId();
  const kept = join(race.dataDir, 'media', 'races', String(id));
  assert.ok(existsSync(join(kept, 'racers', 'pat.png')), 'the folder store keeps it under the race id');
  const { SiteAdmin } = await import('../src/accounts/site-admin.ts');
  const { hostedAccounts } = await import('../src/accounts/race-access.ts');
  const admin = await hostedAccounts().findOrCreate('media-admin@example.com');
  assert.equal(await new SiteAdmin(hostedAccounts(), async (s) => join(race.dataDir, 'hosted', s)).remove(admin, slug, slug), null);
  assert.ok(!existsSync(kept), 'its media are gone');
  assert.equal(((await (await serverPool()).query('SELECT COUNT(*) AS n FROM derby_data.media WHERE race_id = $1', [id])).rows[0]).n, 0);
});
