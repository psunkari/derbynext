// The hosted version's shared tables: every race in one set of tables, each
// row tagged with its race (hosted version, step 3).
//
// - derby_data.<table>: the real table, with race_id first, keys and indexes
//   led by race_id, and row-level security so a connection sees and changes
//   only the rows of the race it was opened for (the derby.race_id setting).
// - derby.<table>: a plain view of it without race_id, which DerbyNext's SQL
//   uses as before (SELECT * included). Inserting through it fills race_id,
//   and numbers the id one past the race's largest (as SQLite does).
//
// The tables are made from DerbyNext's own CREATE TABLE statements (the
// SQLite schema, translated as for a schema-per-race Postgres race), so the
// columns, types and defaults are those every other copy of a race has.

import { createHash } from 'node:crypto';
import type { ClientBase } from 'pg';
import { FAMILIES_TABLE_SQL } from '../domain/families.ts';
import { RACE_EVENTS_TABLE_SQL } from '../domain/race-events.ts';
import { translateDdl } from './pg-db.ts';
import { SQL_SCRIPTS } from './sql-scripts.ts';

export const DATA_SCHEMA = 'derby_data';
export const VIEW_SCHEMA = 'derby';
/** The database role DerbyNext's race connections use: not a superuser, so row-level security applies. */
export const APP_ROLE = 'derbynext_app';
const SCRATCH = 'derby_ddl_scratch';
/** The tables besides the race tables (races, counters): change this when they change. */
const LAYOUT = 'races(race_id, slug, path_key, created, status, name, club, race_date, expected_racers, note, requested_by, decided, decision_note, time_zone, max_racers, max_media_mb, retention_extended_at, retention_warned_at, retention_cleaned_at); admin_log, admin_grants; media; accounts, sign_in_links, account_sessions, race_roles, invites, devices, device_pairings, sessions v9';
const RACE = "current_setting('derby.race_id', true)::bigint";

/** Every table a race has: DerbyNet's schema and the tables DerbyNext adds when first needed. */
export function raceTableStatements(): string[] {
  return [...SQL_SCRIPTS.schema!, RACE_EVENTS_TABLE_SQL, FAMILIES_TABLE_SQL]
    .filter((sql) => /^\s*CREATE\s+(TABLE|(UNIQUE\s+)?INDEX)\b/i.test(sql));
}

/** Names what the shared tables are made from; a different value means the tables need changing. */
export function sharedSchemaVersion(): string {
  return createHash('sha256').update(`${LAYOUT}\n${raceTableStatements().join('\n')}`).digest('hex').slice(0, 16);
}

interface Column { name: string; type: string; notNull: boolean; default: string | null; identity: boolean }

/**
 * Makes the shared tables, views and functions if they aren't there, on a
 * connection that may create schemas and roles. With rebuild, tables made
 * from older statements are dropped and made again (losing their rows);
 * otherwise those are an error.
 */
export async function ensureSharedSchema(admin: ClientBase, options: { rebuild?: boolean } = {}): Promise<void> {
  const version = sharedSchemaVersion();
  await admin.query('SELECT pg_advisory_lock(hashtext($1))', ['derbynext-shared-schema']);
  try {
    const have = await admin.query(
      `SELECT version FROM ${DATA_SCHEMA}.meta`,
    ).then((r) => r.rows[0]?.version as string | undefined, () => undefined);
    if (have === version) return;
    if (have !== undefined && !options.rebuild) {
      await migrateSharedSchema(admin, version);
      return;
    }
    await admin.query('BEGIN');
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${VIEW_SCHEMA} CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS ${DATA_SCHEMA} CASCADE`);
      await build(admin, version);
      await admin.query('COMMIT');
    } catch (err) {
      await admin.query('ROLLBACK');
      throw err;
    }
  } finally {
    await admin.query('SELECT pg_advisory_unlock(hashtext($1))', ['derbynext-shared-schema']);
  }
}

/**
 * Non-destructive migration for existing Cloud SQL / Postgres deployments:
 * adds new columns/tables without dropping race data, then updates meta.version.
 */
async function migrateSharedSchema(admin: ClientBase, version: string): Promise<void> {
  await admin.query('BEGIN');
  try {
    await admin.query(`ALTER TABLE ${DATA_SCHEMA}.races ADD COLUMN IF NOT EXISTS time_zone TEXT NOT NULL DEFAULT ''`);
    await admin.query(`ALTER TABLE ${DATA_SCHEMA}.races ADD COLUMN IF NOT EXISTS max_racers INTEGER NOT NULL DEFAULT 200`);
    await admin.query(`ALTER TABLE ${DATA_SCHEMA}.races ADD COLUMN IF NOT EXISTS max_media_mb INTEGER NOT NULL DEFAULT 2048`);
    await admin.query(`ALTER TABLE ${DATA_SCHEMA}.races ADD COLUMN IF NOT EXISTS retention_extended_at TIMESTAMPTZ`);
    await admin.query(`ALTER TABLE ${DATA_SCHEMA}.races ADD COLUMN IF NOT EXISTS retention_warned_at TIMESTAMPTZ`);
    await admin.query(`ALTER TABLE ${DATA_SCHEMA}.races ADD COLUMN IF NOT EXISTS retention_cleaned_at TIMESTAMPTZ`);
    await admin.query(`UPDATE ${DATA_SCHEMA}.meta SET version = $1`, [version]);
    await admin.query('COMMIT');
  } catch (err) {
    await admin.query('ROLLBACK');
    throw err;
  }
}

async function build(admin: ClientBase, version: string): Promise<void> {
  const q = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows;
  await q(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN CREATE ROLE ${APP_ROLE} NOLOGIN; END IF; END $$`);
  await q(`GRANT ${APP_ROLE} TO CURRENT_USER`);
  await q('CREATE EXTENSION IF NOT EXISTS citext');
  await q(`CREATE SCHEMA ${DATA_SCHEMA}`);
  await q(`CREATE SCHEMA ${VIEW_SCHEMA}`);

  // The race tables as a schema-per-race race has them, made in a scratch schema to read back
  await q(`DROP SCHEMA IF EXISTS ${SCRATCH} CASCADE`);
  await q(`CREATE SCHEMA ${SCRATCH}`);
  await q(`SET LOCAL search_path = ${SCRATCH}, public`);
  for (const sql of raceTableStatements()) await q(translateDdl(sql).replace(/`/g, ''));
  await q('SET LOCAL search_path = public');

  await q(`CREATE TABLE ${DATA_SCHEMA}.meta (version TEXT NOT NULL)`);
  await q(`INSERT INTO ${DATA_SCHEMA}.meta VALUES ($1)`, [version]);
  // Races: made by the server (scripts, tests) approved; requested by an account, pending until the site admin decides
  await q(`CREATE TABLE ${DATA_SCHEMA}.races (race_id BIGSERIAL PRIMARY KEY, slug TEXT UNIQUE, path_key TEXT UNIQUE, created TIMESTAMPTZ NOT NULL DEFAULT now(),
    status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'declined', 'closed')),
    name TEXT NOT NULL DEFAULT '', club TEXT NOT NULL DEFAULT '', race_date DATE, expected_racers INTEGER, note TEXT NOT NULL DEFAULT '',
    requested_by BIGINT, decided TIMESTAMPTZ, decision_note TEXT NOT NULL DEFAULT '',
    time_zone TEXT NOT NULL DEFAULT '', max_racers INTEGER NOT NULL DEFAULT 200, max_media_mb INTEGER NOT NULL DEFAULT 2048,
    retention_extended_at TIMESTAMPTZ, retention_warned_at TIMESTAMPTZ, retention_cleaned_at TIMESTAMPTZ)`);
  // People's accounts (hosted sign-in): the server's own connection reads and writes these, races never do
  await q(`CREATE TABLE ${DATA_SCHEMA}.accounts (account_id BIGSERIAL PRIMARY KEY, email CITEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
    google_sub TEXT UNIQUE, created TIMESTAMPTZ NOT NULL DEFAULT now(), last_sign_in TIMESTAMPTZ)`);
  // Sign-in links sent by email: kept as a hash of the token, used once, short-lived
  await q(`CREATE TABLE ${DATA_SCHEMA}.sign_in_links (token_hash TEXT PRIMARY KEY, email CITEXT NOT NULL, next TEXT NOT NULL DEFAULT '',
    expires TIMESTAMPTZ NOT NULL, used TIMESTAMPTZ)`);
  // Signed-in browsers: a hash of the cookie's token, ended after a stretch without a visit
  await q(`CREATE TABLE ${DATA_SCHEMA}.account_sessions (token_hash TEXT PRIMARY KEY,
    account_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.accounts ON DELETE CASCADE, created TIMESTAMPTZ NOT NULL DEFAULT now(), touched TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE INDEX account_sessions_account ON ${DATA_SCHEMA}.account_sessions (account_id)`);
  // Each person's role at each race
  await q(`CREATE TABLE ${DATA_SCHEMA}.race_roles (race_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE,
    account_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.accounts ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'coordinator', 'crew')), granted TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (race_id, account_id))`);
  await q(`CREATE INDEX race_roles_account ON ${DATA_SCHEMA}.race_roles (account_id)`);
  // Invites to a role at a race: by email, 48 hours, used once (by whoever opens it)
  await q(`CREATE TABLE ${DATA_SCHEMA}.invites (invite_id BIGSERIAL PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
    race_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE, email CITEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'coordinator', 'crew')),
    invited_by BIGINT REFERENCES ${DATA_SCHEMA}.accounts ON DELETE SET NULL, created TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires TIMESTAMPTZ NOT NULL, used TIMESTAMPTZ, used_by BIGINT REFERENCES ${DATA_SCHEMA}.accounts ON DELETE SET NULL)`);
  await q(`CREATE INDEX invites_race ON ${DATA_SCHEMA}.invites (race_id)`);
  // Shared devices paired to a race (screens, timer laptops, photo stations): each holds a token in a cookie
  await q(`CREATE TABLE ${DATA_SCHEMA}.devices (device_id BIGSERIAL PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
    race_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('display', 'timer', 'photo')), name TEXT NOT NULL,
    paired_by BIGINT REFERENCES ${DATA_SCHEMA}.accounts ON DELETE SET NULL,
    created TIMESTAMPTZ NOT NULL DEFAULT now(), touched TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE INDEX devices_race ON ${DATA_SCHEMA}.devices (race_id)`);
  // A device asking to be paired: the code it shows, for 10 minutes
  await q(`CREATE TABLE ${DATA_SCHEMA}.device_pairings (token_hash TEXT PRIMARY KEY,
    race_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE, code TEXT NOT NULL,
    expires TIMESTAMPTZ NOT NULL, device_id BIGINT REFERENCES ${DATA_SCHEMA}.devices ON DELETE CASCADE)`);
  await q(`CREATE INDEX device_pairings_code ON ${DATA_SCHEMA}.device_pairings (race_id, code)`);
  // What site admins did (to a race, or with none: the race is gone, its address in detail); Owners see their race's
  await q(`CREATE TABLE ${DATA_SCHEMA}.admin_log (log_id BIGSERIAL PRIMARY KEY, race_id BIGINT REFERENCES ${DATA_SCHEMA}.races ON DELETE SET NULL,
    slug TEXT NOT NULL DEFAULT '', admin_email TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE INDEX admin_log_race ON ${DATA_SCHEMA}.admin_log (race_id, at)`);
  // A site admin helping at a race as its Owner, for a while
  await q(`CREATE TABLE ${DATA_SCHEMA}.admin_grants (race_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE,
    account_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.accounts ON DELETE CASCADE, granted TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires TIMESTAMPTZ NOT NULL, PRIMARY KEY (race_id, account_id))`);
  // A hosted race's media in the media store (photos, videos, saved races): what's there, for the race's files and its cap
  await q(`CREATE TABLE ${DATA_SCHEMA}.media (race_id BIGINT NOT NULL REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE,
    path TEXT NOT NULL, size BIGINT NOT NULL, written TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (race_id, path))`);
  // Browser sessions at races (what a visit remembers: kiosk address, votes, family): key "<slug>:<id>"
  await q(`CREATE TABLE ${DATA_SCHEMA}.sessions (key TEXT PRIMARY KEY, data TEXT NOT NULL, touched BIGINT NOT NULL)`);
  // Which tables a race has, and the column that numbers each one's rows
  await q(`CREATE TABLE ${DATA_SCHEMA}.race_tables (name TEXT PRIMARY KEY, id_column TEXT)`);
  // The next id per race and table: dropped before each INSERT, so it starts again one past the largest
  await q(`CREATE TABLE ${DATA_SCHEMA}.id_counters (race_id BIGINT NOT NULL DEFAULT ${RACE} REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE,`
    + ' name TEXT NOT NULL, n BIGINT NOT NULL, PRIMARY KEY (race_id, name))');
  await q(`CREATE FUNCTION ${DATA_SCHEMA}.next_id(tbl TEXT, col TEXT) RETURNS BIGINT LANGUAGE plpgsql AS $f$
    DECLARE r BIGINT := ${RACE}; nid BIGINT;
    BEGIN
      UPDATE ${DATA_SCHEMA}.id_counters SET n = n + 1 WHERE race_id = r AND name = tbl RETURNING n INTO nid;
      IF NOT FOUND THEN
        EXECUTE format('SELECT COALESCE(MAX(%I), 0) + 1 FROM ${DATA_SCHEMA}.%I WHERE race_id = $1', col, tbl) INTO nid USING r;
        INSERT INTO ${DATA_SCHEMA}.id_counters (race_id, name, n) VALUES (r, tbl, nid);
      END IF;
      RETURN nid;
    END $f$`);

  const tables = (await q(`SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY c.relname`, [SCRATCH])) as { oid: number; relname: string }[];
  for (const { oid, relname: table } of tables) {
    const columns = (await q(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull",
        pg_get_expr(d.adbin, d.adrelid) AS default, a.attidentity <> '' AS identity
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [oid])) as Column[];
    const idColumn = columns.find((c) => c.identity)?.name ?? null;
    const defs = [`race_id BIGINT NOT NULL DEFAULT ${RACE} REFERENCES ${DATA_SCHEMA}.races ON DELETE CASCADE`];
    for (const c of columns) {
      if (c.identity) defs.push(`${c.name} BIGINT NOT NULL DEFAULT ${DATA_SCHEMA}.next_id('${table}', '${c.name}')`);
      else defs.push(`${c.name} ${c.type}${c.notNull ? ' NOT NULL' : ''}${c.default !== null ? ` DEFAULT ${c.default}` : ''}`);
    }
    // Keys and unique columns, within the race
    const constraints = (await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1 AND contype IN ('p', 'u') ORDER BY contype, conname`, [oid])) as { def: string }[];
    for (const { def } of constraints) defs.push(def.replace(/^(PRIMARY KEY|UNIQUE) \(/, '$1 (race_id, '));
    await q(`CREATE TABLE ${DATA_SCHEMA}.${table} (${defs.join(', ')})`);
    const indexes = (await q(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2
      AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE conrelid = $3) ORDER BY indexname`, [SCRATCH, table, oid])) as { indexdef: string }[];
    for (const { indexdef } of indexes) {
      await q(indexdef.replace(` ON ${SCRATCH}.`, ` ON ${DATA_SCHEMA}.`).replace(/USING btree \(/, 'USING btree (race_id, '));
    }
    await q(`ALTER TABLE ${DATA_SCHEMA}.${table} ENABLE ROW LEVEL SECURITY`);
    await q(`ALTER TABLE ${DATA_SCHEMA}.${table} FORCE ROW LEVEL SECURITY`);
    await q(`CREATE POLICY race ON ${DATA_SCHEMA}.${table} USING (race_id = ${RACE}) WITH CHECK (race_id = ${RACE})`);
    await q(`CREATE VIEW ${VIEW_SCHEMA}.${table} WITH (security_invoker = true) AS SELECT ${columns.map((c) => c.name).join(', ')} FROM ${DATA_SCHEMA}.${table}`);
    await q(`INSERT INTO ${DATA_SCHEMA}.race_tables VALUES ($1, $2)`, [table, idColumn]);
  }
  await q(`DROP SCHEMA ${SCRATCH} CASCADE`);

  for (const t of ['id_counters']) {
    await q(`ALTER TABLE ${DATA_SCHEMA}.${t} ENABLE ROW LEVEL SECURITY`);
    await q(`ALTER TABLE ${DATA_SCHEMA}.${t} FORCE ROW LEVEL SECURITY`);
    await q(`CREATE POLICY race ON ${DATA_SCHEMA}.${t} USING (race_id = ${RACE}) WITH CHECK (race_id = ${RACE})`);
  }
  await q(`GRANT USAGE ON SCHEMA ${DATA_SCHEMA}, ${VIEW_SCHEMA} TO ${APP_ROLE}`);
  await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${DATA_SCHEMA}, ${VIEW_SCHEMA} TO ${APP_ROLE}`);
  // Races are made and listed by the server's own connection, not by a race's
  await q(`REVOKE ALL ON ${DATA_SCHEMA}.races, ${DATA_SCHEMA}.meta, ${DATA_SCHEMA}.accounts, ${DATA_SCHEMA}.sign_in_links,`
    + ` ${DATA_SCHEMA}.account_sessions, ${DATA_SCHEMA}.race_roles, ${DATA_SCHEMA}.invites, ${DATA_SCHEMA}.devices,`
    + ` ${DATA_SCHEMA}.device_pairings, ${DATA_SCHEMA}.admin_log, ${DATA_SCHEMA}.admin_grants, ${DATA_SCHEMA}.media, ${DATA_SCHEMA}.sessions FROM ${APP_ROLE}`);
  await q(`REVOKE INSERT, UPDATE, DELETE ON ${DATA_SCHEMA}.race_tables FROM ${APP_ROLE}`);
  await q(`GRANT EXECUTE ON FUNCTION ${DATA_SCHEMA}.next_id(TEXT, TEXT) TO ${APP_ROLE}`);
}
