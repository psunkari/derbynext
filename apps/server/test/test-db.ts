// A fresh race with DerbyNet's schema for tests that work on the database
// directly: in memory on SQLite, or a new schema on Postgres when
// DERBYNEXT_POSTGRES is set.

import { DatabaseSync } from 'node:sqlite';
import { scratchPgRace } from '../src/db/race-db.ts';
import { Settings } from '../src/db/settings.ts';
import { SQL_SCRIPTS } from '../src/db/sql-scripts.ts';
import { SqliteDb, type TypedDb } from '../src/db/typed-db.ts';

/** An empty race (no tables) on the database the tests run on. */
export async function emptyDb(): Promise<TypedDb> {
  return await scratchPgRace() ?? new SqliteDb(new DatabaseSync(':memory:'));
}

/** A race with DerbyNet's schema, and its settings. */
export async function schemaDb(): Promise<{ db: TypedDb; settings: Settings }> {
  const db = await emptyDb();
  for (const stmt of SQL_SCRIPTS.schema) await db.exec(stmt);
  return { db, settings: await Settings.load(db) };
}
