// The media store's two backends: a folder with links this server checks,
// and Cloud Storage (against a stand-in that checks V4 signatures).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FolderStore, GcsStore, MEDIA_PATH, validKey } from '../src/media/object-store.ts';
import { startGcsStandIn } from './gcs-stand-in.ts';

test('media keys stay inside the store', () => {
  assert.ok(validKey('races/12/photos/original/Ann Lee.jpg'));
  for (const bad of ['', '/races/1/x', 'races/../x', 'races//x', 'races/1/./x', 'a\\b', 'races/1/x?y']) assert.ok(!validKey(bad), bad);
});

test('the folder store keeps files and checks its own signed links', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'derbynext-media-'));
  try {
    const store = new FolderStore(dir, Buffer.from('secret'));
    await store.put('races/1/photos/a b.jpg', Buffer.from('jpeg'), 'image/jpeg');
    assert.equal((await store.get('races/1/photos/a b.jpg'))?.toString(), 'jpeg');
    const url = new URL(await store.signedUrl('races/1/photos/a b.jpg', 'http://site.example', 'image/jpeg'));
    assert.equal(url.origin, 'http://site.example');
    assert.ok(url.pathname.startsWith(MEDIA_PATH));
    const key = decodeURIComponent(url.pathname.slice(MEDIA_PATH.length));
    assert.equal(key, 'races/1/photos/a b.jpg');
    assert.ok(store.checkLink(key, url.searchParams), 'a good link');
    const tampered = new URLSearchParams(url.searchParams);
    tampered.set('expires', String(Number(tampered.get('expires')) + 60));
    assert.equal(store.checkLink(key, tampered), null, 'a changed expiry');
    assert.equal(store.checkLink('races/2/photos/a b.jpg', url.searchParams), null, 'another file');
    const old = new URLSearchParams(url.searchParams);
    old.set('expires', '1000');
    assert.equal(store.checkLink(key, old), null, 'expired');
    await store.deletePrefix('races/1/');
    assert.equal(await store.get('races/1/photos/a b.jpg'), null);
    assert.equal(store.checkLink('../x', url.searchParams), null, 'a key outside the store');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cloud Storage: upload, read, signed links Cloud Storage accepts, delete', async () => {
  const gcs = await startGcsStandIn();
  try {
    const store = new GcsStore(gcs.bucket, { endpoint: gcs.endpoint, key: gcs.key });
    const key = "races/7/photos/original/O'Brien (1).jpg";
    await store.put(key, Buffer.from('photo bytes'), 'image/jpeg');
    assert.equal(gcs.objects.get(key)?.contentType, 'image/jpeg');
    assert.equal((await store.get(key))?.toString(), 'photo bytes');
    assert.equal(await store.get('races/7/none.jpg'), null);

    const link = await store.signedUrl(key, 'http://ignored', 'image/jpeg');
    assert.match(link, /X-Goog-Algorithm=GOOG4-RSA-SHA256/);
    const res = await fetch(link);
    assert.equal(res.status, 200, gcs.refusals.join(', '));
    assert.equal(await res.text(), 'photo bytes');
    const forged = link.replace(/X-Goog-Signature=[0-9a-f]{4}/, 'X-Goog-Signature=0000');
    assert.equal((await fetch(forged)).status, 403);
    assert.equal((await fetch(link.replace('races/7', 'races/8'))).status, 403, 'a link is for its object only');

    await store.put('races/7/videos/a.webm', Buffer.from('v'), 'video/webm');
    await store.put('races/8/videos/b.webm', Buffer.from('v'), 'video/webm');
    await store.deletePrefix('races/7/');
    assert.deepEqual([...gcs.objects.keys()], ['races/8/videos/b.webm']);
  } finally {
    await gcs.close();
  }
});
