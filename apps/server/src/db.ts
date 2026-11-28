// The race's SQLite database (DerbyNet's format) through Node's built-in driver.

import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDb } from './db/typed-db.ts';
import { runStartupMigrations } from './db/schema.ts';

export interface DbSummary {
  path: string;
  tables: number;
  racers: number | null;
}

export async function openDatabase(path: string): Promise<DatabaseSync> {
  const db = new DatabaseSync(path);
  // Another program (a copy, a backup tool) may hold the file a moment; wait instead of failing on locks.
  db.exec('PRAGMA busy_timeout = 5000');
  await runStartupMigrations(new SqliteDb(db));
  return db;
}

const cache = new Map<string, { db: DatabaseSync; file: string }>();

/** Which file is at the path now (a database deleted and made again is a new file). */
function fileIdentity(path: string): string {
  try {
    const st = statSync(path);
    return `${st.dev}:${st.ino}`;
  } catch {
    return 'missing';
  }
}

/**
 * One open connection per database file, shared across requests. If the
 * file has been replaced (set-up, or a test resetting the database), the old
 * connection would still see the deleted file, so a new one is opened.
 */
export async function dbFor(path: string): Promise<DatabaseSync> {
  const file = fileIdentity(path);
  const cached = cache.get(path);
  if (cached && cached.file === file && file !== 'missing') return cached.db;
  if (cached) {
    cache.delete(path);
    try { cached.db.close(); } catch { /* already closed */ }
  }
  const db = await openDatabase(path);
  cache.set(path, { db, file: fileIdentity(path) });
  return db;
}

/** Closes all cached SQLite database handles on process shutdown. */
export function closeSqliteDbs(): void {
  for (const { db } of cache.values()) {
    try { db.close(); } catch { /* ignore */ }
  }
  cache.clear();
}

export function summarize(db: DatabaseSync, path: string): DbSummary {
  const tables = db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")
    .get() as { n: number };
  let racers: number | null = null;
  try {
    racers = (db.prepare('SELECT COUNT(*) AS n FROM RegistrationInfo').get() as { n: number }).n;
  } catch {
    // Database exists but DerbyNet's schema has not been created yet.
  }
  return { path, tables: tables.n, racers };
}
