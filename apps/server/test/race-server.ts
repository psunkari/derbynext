// A DerbyNext server on a fresh race in a temporary folder, for tests that
// go through HTTP. Sign in with coordinator().

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { raceDb } from '../src/db/race-db.ts';
import { raceBase } from './race-base.ts';
import type { TypedDb } from '../src/db/typed-db.ts';
import { AppContext } from '../src/app-context.ts';
import { diskFiles, setWebsiteFiles } from '../src/http/static-files.ts';
import { ChangeFeed } from '../src/live/change-feed.ts';
import { buildPages } from '../src/pages/index.ts';
import { buildRegistry } from '../src/routes/index.ts';
import { createServer } from '../src/server.ts';
import { sessionStoreFor } from '../src/session/store.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';

export interface RaceServer {
  baseUrl: string;
  workDir: string;
  dataDir: string;
  /** The race's database file */
  database: string;
  /** Signs in as the race coordinator; returns the cookie header to send. */
  coordinator(): Promise<string>;
  /** The race's database, as the server opens it (SQLite, or Postgres with DERBYNEXT_POSTGRES). */
  db(): Promise<TypedDb>;
  /** Runs SQL statements (separated by ";\n") on the race's database directly, as setup or an import might leave it. */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export async function startRaceServer(prefix: string): Promise<RaceServer> {
  const workDir = mkdtempSync(join(tmpdir(), prefix));
  const configDir = join(workDir, 'config');
  const dataDir = join(workDir, 'data');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const race = ensureRace({ configDir, dataDir });
  assert.ok(race.created);
  const websiteDir = fileURLToPath(new URL('../../../website', import.meta.url));
  const staticFiles = diskFiles(websiteDir);
  setWebsiteFiles(staticFiles);
  const store = sessionStoreFor(join(configDir, 'sessions.sqlite'));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const app = new AppContext(store, () => readInstallation({ cwd: websiteDir, configDir, dataDir, timezone }));
  const changes = new ChangeFeed();
  const { server } = createServer({
    app, changes, staticFiles, registry: buildRegistry({ app }),
    pages: { pages: buildPages(), env: app.pageEnvironment() }, dbPath: race.database,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = await raceBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, race.database);

  return {
    baseUrl, workDir, dataDir, database: race.database,
    async coordinator() {
      const res = await fetch(new URL('api/actions/role.login', baseUrl), {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ name: 'RaceCoordinator', password: 'doyourbest' }),
      });
      assert.equal(res.status, 200);
      const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
      assert.ok(cookie, 'a session cookie');
      return cookie;
    },
    async db() {
      return await raceDb(race.database);
    },
    async exec(sql) {
      const db = await raceDb(race.database);
      for (const statement of sql.split(/;\s*\n/)) if (statement.trim()) await db.exec(statement);
    },
    async close() {
      changes.close();
      await new Promise<void>((resolve) => (server as http.Server).close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
