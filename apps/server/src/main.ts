// Entry point: `node apps/server/src/main.ts`
//
// Environment:
//   PORT                    port to listen on (default 8000)
//   HOST                    address to bind (default 0.0.0.0, so phones and kiosks on the venue Wi-Fi can connect)
//   DERBYNEXT_DB            optional path to the race SQLite file, shown on /_derbynext/health
//   DERBYNEXT_WEBSITE       folder of browser files to serve (default: the repository's
//                           website folder; a single-file build carries its own)
//   DERBYNEXT_SESSIONS      SQLite file for login sessions (default: <configDir>/sessions.sqlite)
//   DERBYNEXT_TIMEZONE      time zone for dates (default: this computer's)
//   DERBYNEXT_FIRST_RUN=1   if no race is set up yet, make one before starting
//                           (in DERBYNEXT_DATA_DIR, default ~/DerbyNext; config in
//                           DERBYNEXT_CONFIG_DIR, default ~/DerbyNext/config)

import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppContext, hostedRaceFolder, raceKey } from './app-context.ts';
import { Settings } from './db/settings.ts';
import { closeRaceDbs, hosted, postgresUrl, raceDb } from './db/race-db.ts';
import { getLiveRaceState } from './domain/live-state.ts';
import { diskFiles, embeddedFiles, setWebsiteFiles } from './http/static-files.ts';
import { LocalTimer } from './live/local-timer.ts';
import { SimulatedTimer } from './live/simulated-timer.ts';
import { HostedSimulatedTimers } from './live/hosted-timers.ts';
import { ChangeFeed } from './live/change-feed.ts';
import { buildPages } from './pages/index.ts';
import { buildRegistry } from './routes/index.ts';
import { createServer, HEALTH_PATH } from './server.ts';
import { sessionStoreFor } from './session/store.ts';
import { ensureRace } from './setup/first-run.ts';
import { readInstallation, upgradeDatabaseName } from './setup/installation.ts';

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? '0.0.0.0';
const dbPath = process.env.DERBYNEXT_DB || undefined;
const log = (line: string) => console.error(line);

if (hosted()) {
  const pgUrl = postgresUrl();
  try {
    new URL(pgUrl ?? '');
  } catch {
    console.error('Invalid DERBYNEXT_POSTGRES URL (make sure any special characters in the password are URL-encoded).');
    process.exit(1);
  }
  const pubUrl = process.env.DERBYNEXT_PUBLIC_URL?.trim();
  if (!pubUrl) {
    console.warn('Warning: DERBYNEXT_PUBLIC_URL is not set in hosted mode; emailed links will fall back to the request Host header.');
  } else {
    try {
      const parsed = new URL(pubUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
    } catch {
      console.error('Invalid DERBYNEXT_PUBLIC_URL (expected an http:// or https:// URL).');
      process.exit(1);
    }
  }
}

const home = join(homedir(), 'DerbyNext');
const configDir = process.env.DERBYNEXT_CONFIG_DIR ?? process.env.DERBYNET_CONFIG_DIR ?? join(home, 'config');
const dataDir = process.env.DERBYNEXT_DATA_DIR ?? process.env.DERBYNET_DATA_DIR ?? home;
if (!hosted() && process.env.DERBYNEXT_FIRST_RUN !== '0') {
  const race = ensureRace({ configDir, dataDir });
  if (race.created && race.reused) {
    console.log(`Using the race in ${race.folder}`);
  } else if (race.created) {
    console.log(`Made a new race in ${race.folder}`);
    console.log('  log in as Race Coordinator (password "doyourbest") to set it up');
  }
}

const sessionsPath = process.env.DERBYNEXT_SESSIONS ?? join(configDir, 'sessions.sqlite');
const store = sessionStoreFor(sessionsPath);

/** Set by scripts/build.ts in single-file builds. */
declare const DERBYNEXT_BUILD_ID: string | undefined;
const websiteDir = process.env.DERBYNEXT_WEBSITE
  ?? (import.meta.url ? fileURLToPath(new URL('../../../website', import.meta.url)) : undefined);
const staticFiles = embeddedFiles(typeof DERBYNEXT_BUILD_ID === 'string' ? DERBYNEXT_BUILD_ID : 'dev')
  ?? (websiteDir ? diskFiles(websiteDir) : undefined);
if (staticFiles) setWebsiteFiles(staticFiles);

const timezone = process.env.DERBYNEXT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
const installation = { cwd: websiteDir ?? process.cwd(), configDir, dataDir, timezone };
if (!hosted()) {
  try {
    const renamed = upgradeDatabaseName(installation);
    if (renamed) console.log(`Renamed the race database to ${renamed}`);
  } catch (err) {
    log(`Couldn't rename the race database: ${(err as Error).message}`);
  }
}
const readEnvironment = () => readInstallation(installation);
const app = new AppContext(store, readEnvironment);
const registry = buildRegistry({ app, log });
const pages = { pages: buildPages(), env: app.pageEnvironment() };

const changes = new ChangeFeed();
changes.setStateProvider(async () => {
  // The race of the browsers being told (hosted, that race's environment)
  const env = await app.environment();
  const resolvedDbPath = dbPath ?? raceKey(env.connection);
  if (!env.configured || !resolvedDbPath) return null;
  const db = await raceDb(resolvedDbPath);
  return await getLiveRaceState(db, await Settings.load(db));
});
// Switched on in Settings: the server plays the timer itself
let simEnv: { at: number; env: ReturnType<typeof readEnvironment> } | null = null;
const simulatedTimer = new SimulatedTimer(async () => {
  // It looks several times a second; the race folder rarely changes
  if (!simEnv || Date.now() - simEnv.at > 5000) simEnv = { at: Date.now(), env: readEnvironment() };
  const env = simEnv.env;
  const resolvedDbPath = dbPath ?? raceKey(env.connection);
  if (!env.configured || !resolvedDbPath) return null;
  const db = await raceDb(resolvedDbPath);
  return { db, settings: await Settings.load(db), homedir: env.homedir };
}, (action) => changes.publish(action), { log });
// Hosted, each race with a simulated timer on (a practice derby) gets its own; locally the one above
const hostedSimulatedTimers = new HostedSimulatedTimers(() => new SimulatedTimer(async () => {
  // Inside the race's context: its database and folder
  const env = await app.environment();
  const key = raceKey(env.connection);
  if (!env.configured || !key) return null;
  const db = await raceDb(key);
  return { db, settings: await Settings.load(db), homedir: env.homedir };
}, (action) => changes.publish(action), { log }), async (slug) => hostedRaceFolder(await app.environment(), slug));
if (hosted()) hostedSimulatedTimers.start();
else simulatedTimer.start();
// Switched on in Settings: the server drives the timer plugged into this computer
const localTimer = new LocalTimer(async () => {
  if (!simEnv || Date.now() - simEnv.at > 5000) simEnv = { at: Date.now(), env: readEnvironment() };
  const env = simEnv.env;
  const resolvedDbPath = dbPath ?? raceKey(env.connection);
  if (!env.configured || !resolvedDbPath) return null;
  const db = await raceDb(resolvedDbPath);
  return { db, settings: await Settings.load(db), homedir: env.homedir };
}, (action) => changes.publish(action), { log });
if (!hosted()) localTimer.start();

const { server } = createServer({
  app,
  changes,
  staticFiles,
  pages,
  registry,
  dbPath,
  log,
});

server.listen(port, host, () => {
  console.log(`DerbyNext listening on http://${host}:${port}`);
  console.log(`  calls: ${registry.list().length ? registry.list().join(', ') : 'none'}`);
  console.log(`  pages: ${pages.pages.list().join(', ')}`);
  console.log(`  health: http://localhost:${port}${HEALTH_PATH}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    const force = setTimeout(() => process.exit(1), 5000);
    force.unref();
    changes.close(); // live-update streams would keep the server open
    simulatedTimer.stop();
    hostedSimulatedTimers.stop();
    void localTimer.stop();
    server.close(() => {
      void closeRaceDbs().finally(() => process.exit(0));
    });
  });
}
