// Places where DerbyNext used to copy a DerbyNet quirk and no longer does:
// calls that now ask for permission, names that print, photo file names.

import { racePathFor } from './race-base.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppContext } from '../src/app-context.ts';
import { diskFiles, setWebsiteFiles } from '../src/http/static-files.ts';
import { ChangeFeed } from '../src/live/change-feed.ts';
import { buildPages } from '../src/pages/index.ts';
import { buildRegistry } from '../src/routes/index.ts';
import { createServer } from '../src/server.ts';
import { sessionStoreFor } from '../src/session/store.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';
import { drawable } from '../src/printables/fonts.ts';
import { storedName } from '../src/domain/photo-library.ts';

let workDir = '';
let server: http.Server;
let changes: ChangeFeed;
let baseUrl = '';

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'derbynext-carry-overs-'));
  const configDir = join(workDir, 'config');
  const dataDir = join(workDir, 'data');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const race = ensureRace({ configDir, dataDir });
  const racePath = race.created ? await racePathFor(race.database) : "/";
  assert.ok(race.created);
  const websiteDir = fileURLToPath(new URL('../../../website', import.meta.url));
  const staticFiles = diskFiles(websiteDir);
  setWebsiteFiles(staticFiles);
  const store = sessionStoreFor(join(configDir, 'sessions.sqlite'));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const app = new AppContext(store, () => readInstallation({ cwd: websiteDir, configDir, dataDir, timezone }));
  changes = new ChangeFeed();
  ({ server } = createServer({
    app, changes, staticFiles, registry: buildRegistry({ app }),
    pages: { pages: buildPages(), env: app.pageEnvironment() }, dbPath: race.database,
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${racePath}`;
});

after(async () => {
  changes?.close();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('a visitor who is not signed in cannot download the whole race', async () => {
  const res = await fetch(new URL('api/queries/snapshot.get', baseUrl));
  const body = await res.json() as { ok: boolean; code?: string };
  assert.equal(body.ok, false);
  assert.equal(body.code, 'notauthorized');
});

for (const action of ['playlist.start', 'replay.message']) {
  test(`a visitor who is not signed in cannot use ${action}`, async () => {
    const res = await fetch(new URL(`api/actions/${action}`, baseUrl), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const body = await res.json() as { ok: boolean; code?: string };
    assert.equal(body.ok, false);
    assert.notEqual(body.code, undefined);
    assert.ok(['notauthorized', 'not-ready'].includes(body.code!), `${action}: ${body.code}`);
  });
}

test('names print in their own letters, or plain ones where a font lacks them', () => {
  // Liberation Sans and Serif (Helvetica and Times) have accented Latin, Greek, Cyrillic and Vietnamese
  assert.equal(drawable('helvetica', 'Zoë Müller'), 'Zoë Müller');
  assert.equal(drawable('helvetica', 'Łukasz Wójcik'), 'Łukasz Wójcik');
  assert.equal(drawable('times', 'Nguyễn Văn An'), 'Nguyễn Văn An');
  assert.equal(drawable('timesb', 'Ştefan Олег'), 'Ştefan Олег');
  // Black Chancery (names on certificates) has fewer
  assert.equal(drawable('black-chancery', 'Łukasz Šimek'), 'Lukasz Simek');
  assert.equal(drawable('black-chancery', 'Zoë'), 'Zoë');
  assert.equal(drawable('helvetica', '李'), '?');
  assert.equal(drawable('helvetica', 'Ada 🏎️'), 'Ada ?');
});

test('a second photo with the same name gets a number at the end', () => {
  const taken = new Set(['car.jpg', 'car_1.jpg', 'photo']);
  assert.equal(storedName('car.jpg', (n) => taken.has(n)), 'car_2.jpg');
  assert.equal(storedName('photo', (n) => taken.has(n)), 'photo_1');
});
