// Shared database schema checks and startup migrations.

import { Settings } from './settings.ts';
import { EXPECTED_SCHEMA_VERSION, SQL_SCRIPTS } from './sql-scripts.ts';
import { tableExists, TypedDb } from './typed-db.ts';

export const EXPECTED_SCHEMA = EXPECTED_SCHEMA_VERSION;

export { tableExists };

/** True when the database has the schema these ports were written against. */
export async function currentSchema(db: TypedDb): Promise<boolean> {
  const raw = (await Settings.load(db)).get('schema');
  const version = raw === undefined ? 1 : Number(raw);
  return version === EXPECTED_SCHEMA;
}

/**
 * Tables DerbyNet made the first time something needed them (screens, the
 * racing order, scenes, camera messages): made when a race opens, so a
 * DerbyNet race has them before anything asks.
 */
const ON_DEMAND_TABLES: [table: string, script: string][] = [
  ['Kiosks', 'kiosk-table'],
  ['MessageQueue', 'message-queue-table'],
  ['Playlist', 'playlist-table'],
  ['Scenes', 'scene-tables'],
];

export async function addOnDemandTables(db: TypedDb): Promise<void> {
  for (const [table, script] of ON_DEMAND_TABLES) {
    if (await tableExists(db, table)) continue;
    for (const stmt of SQL_SCRIPTS[script] ?? []) await db.exec(stmt);
  }
}

/** Why a race's database can't answer yet, for a call that needs it. */
export async function notReadyMessage(db: TypedDb): Promise<{ code: string; message: string }> {
  return await currentSchema(db)
    ? { code: 'not-ready', message: 'That can’t be done with the values sent.' }
    : { code: 'schema', message: 'This race’s database is from an older version: open Race Files and press Update Database.' };
}

export const NO_RACE = { code: 'no-race', message: 'No race is set up yet: open Race Files to start one.' } as const;

/**
 * Idempotent startup migrations run when a SQLite database is opened.
 * Replaces on-demand request-time migrations like migrateDropSlowest().
 */
export async function runStartupMigrations(tdb: TypedDb): Promise<void> {
  try {
    if (!await tableExists(tdb, 'RaceInfo')) return;
    await tdb.run('DELETE FROM RaceInfo WHERE raceinfoid NOT IN (SELECT MAX(raceinfoid) FROM RaceInfo GROUP BY itemkey)');
    const settings = await Settings.load(tdb);
    if (await currentSchema(tdb)) await addOnDemandTables(tdb);
    if (settings.boolean('drop-slowest')) {
      const scoring = settings.get('scoring');
      if (scoring === undefined || scoring === '-1') {
        await settings.set('scoring', 1);
      }
    }
  } catch {
    // Database may not be initialized yet or may be read-only.
  }
}
