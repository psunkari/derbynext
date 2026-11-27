// First run: when no race database has been set up yet, make one, so a new
// install opens straight onto a race that's ready for racers instead of
// the set-up page. Once the config exists, start-up leaves the race alone.
// If the race's folder is there but the config isn't (a first run stopped
// part way, or the config was deleted), the race in it is used again, data
// and all, rather than made afresh.

import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SQL_SCRIPTS } from '../db/sql-scripts.ts';
import { makeRaceFolder } from '../routes/setup.ts';
import { CONFIG_FILENAME, DATABASE_FILENAME, defaultRoles, writeDerbyNextConfig } from './installation.ts';

export interface FirstRunOptions {
  /** Config folder (DERBYNEXT_CONFIG_DIR). */
  configDir: string;
  /** Where races' folders go (DERBYNEXT_DATA_DIR). */
  dataDir: string;
  /** The new race's folder name. */
  name?: string;
  now?: Date;
}

export type FirstRunResult =
  | { created: false }
  | { created: true; folder: string; database: string; reused: boolean };

export function ensureRace(options: FirstRunOptions): FirstRunResult {
  const nativeConfig = join(options.configDir, CONFIG_FILENAME);
  const legacyConfig = join(options.configDir, 'config-database.inc');
  if (existsSync(nativeConfig) || existsSync(legacyConfig)) return { created: false };

  const year = String((options.now ?? new Date()).getFullYear());
  const folder = join(options.dataDir, year, options.name ?? 'Pinewood Derby');
  const reused = existsSync(folder);
  const made = makeRaceFolder(folder, reused);
  if ('code' in made) throw new Error(`Couldn't make the race folder: ${made.message}`);

  const database = join(folder, DATABASE_FILENAME);
  const db = new DatabaseSync(database);
  try {
    // A database that's set up already is kept as it is
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'RaceInfo'").get()) {
      db.exec('BEGIN');
      for (const sql of SQL_SCRIPTS.schema) db.exec(sql);
      const setting = db.prepare('INSERT INTO RaceInfo(itemkey, itemvalue) VALUES(?, ?)');
      for (const [key, value] of made.settings) setting.run(key, value);
      db.exec('COMMIT');
    }
  } finally {
    db.close();
  }
  try { chmodSync(database, 0o644); } catch { /* not ours to change */ }

  writeDerbyNextConfig(options.configDir, {
    version: 1,
    connection: 'sqlite:' + database,
    homedir: folder,
    roles: defaultRoles(),
    post_setup_role: 'RaceCoordinator',
  });
  return { created: true, folder, database, reused };
}
