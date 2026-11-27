// run_sql_script() from website/inc/sql-script.inc: runs one of the SQL
// scripts (db/sql-scripts.ts) statement by statement, stopping at the first
// failure, and reports each statement with PDO::exec's result (rows changed).

import type { TypedDb } from '../db/typed-db.ts';
import { SQL_SCRIPTS } from '../db/sql-scripts.ts';

export interface Executed {
  sql: string;
  result: number | null;
}

/** RaceInfo values the schema script would erase but setup keeps. */
export const RACE_INFO_KEYS_FOR_SCHEMA_SCRIPT = ['photo-directory', 'car-photo-directory', 'video-directory',
  'logs-directory', 'lane_count', '_websocket_url', '_ws_trigger_port'];

export function hasSqlScript(name: string): boolean {
  return Object.hasOwn(SQL_SCRIPTS, name);
}

/** PDO's error code for a failed statement: "sql" + SQLSTATE + "-" + SQLite's code. */
function sqlFailure(out: ScriptOutcome, sql: string, error: unknown): void {
  const e = error as { errcode?: number; errstr?: string; message?: string };
  const message = e.message ?? String(error);
  out.failure(`sqlHY000-${e.errcode ?? 1}`, `${sql} failed: ${message} [EOM]`);
}

/**
 * The statements update-schema runs: whatever each schema version after the
 * database's own added. Only databases from schema 8 (partitions) on: older
 * DerbyNet databases can't be updated here (DerbyNet itself can bring them up to date first).
 */
export function updateSchemaStatements(schema: number): readonly string[] | null {
  if (schema < 8) return null;
  const steps: [number, string[]][] = [
    [9, [...SQL_SCRIPTS['event-lane-details']!, 'ALTER TABLE Events ADD COLUMN finishid INTEGER']],
    [10, [...SQL_SCRIPTS['action-history']!, 'ALTER TABLE Ranks ADD COLUMN ntrophies INTEGER DEFAULT -1',
      'ALTER TABLE RegistrationInfo ADD COLUMN checkin_time INTEGER']],
  ];
  const updates: string[] = [];
  for (const [version, statements] of steps) {
    if (schema < version) {
      updates.push(...statements, "DELETE FROM RaceInfo WHERE itemkey = 'schema'",
        `INSERT INTO RaceInfo(itemkey, itemvalue) VALUES('schema', '${version}')`);
    }
  }
  return updates;
}

/** Where a script reports how it went. */
export interface ScriptOutcome {
  failure(code: string, description: string): void;
  success(): void;
}

export async function runSqlScript(db: TypedDb, name: string, out: ScriptOutcome,
  statements: readonly string[] | undefined = SQL_SCRIPTS[name]): Promise<{ ok: boolean; executed: Executed[] }> {
  const executed: Executed[] = [];
  const script = statements;
  if (!script) {
    out.failure('sqlnoscript', `SQL script ${name} not found.`);
    return { ok: false, executed };
  }
  // DerbyNet reports a failed statement with the previous statement's result.
  let result: number | null = null;
  for (const sql of script) {
    try {
      result = (await db.run(sql)).changes;
      executed.push({ sql, result });
    } catch (error) {
      executed.push({ sql, result });
      sqlFailure(out, sql, error);
      return { ok: false, executed };
    }
  }
  out.success();
  return { ok: true, executed };
}
