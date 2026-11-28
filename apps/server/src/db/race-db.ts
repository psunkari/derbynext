// Opens a race's database: the SQLite file itself, or, when DERBYNEXT_POSTGRES
// names a Postgres server, a Postgres schema made from that file the first
// time it's opened (hosted version, step 2: lets the whole server and its
// tests run on Postgres before races share tables in step 3).

import type { RaceStatus } from '../http/race-context.ts';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Pool } from 'pg';
import { closeSqliteDbs, dbFor } from '../db.ts';
import { PgDb } from './pg-db.ts';
import { APP_ROLE, DATA_SCHEMA, ensureSharedSchema, VIEW_SCHEMA } from './shared-schema.ts';
import { SQL_SCRIPTS } from './sql-scripts.ts';
import { SqliteDb, type TypedDb } from './typed-db.ts';

/** The Postgres server races run on, if any. */
export function postgresUrl(): string | undefined {
  return process.env.DERBYNEXT_POSTGRES?.trim() || undefined;
}

/** The hosted version: races share one set of tables on Postgres, each row tagged with its race. */
export function hosted(): boolean {
  return process.env.DERBYNEXT_HOSTED === '1' && postgresUrl() !== undefined;
}

/**
 * A race's database, by its key: a race file's path (SQLite, or with
 * DERBYNEXT_POSTGRES a Postgres race made from that file), or "race:<slug>"
 * for a hosted race (made by createHostedRace).
 */
export async function raceDb(key: string): Promise<TypedDb> {
  const url = postgresUrl();
  if (key.startsWith(RACE_KEY)) {
    if (!url || !hosted()) throw new Error('Hosted races need DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES');
    return await hostedRace(url, key.slice(RACE_KEY.length));
  }
  if (!url) return new SqliteDb(await dbFor(key));
  return await pgRace(url, key);
}

const RACE_KEY = 'race:';

/** The key raceDb() opens a hosted race by. */
export function hostedRaceKey(slug: string): string {
  return RACE_KEY + slug;
}

async function hostedRace(url: string, slug: string): Promise<PgDb> {
  const key = hostedRaceKey(slug);
  let opening = pools.get(key);
  if (!opening) {
    opening = (async () => {
      const pg = await setUpServer(url);
      const id = await raceIdForSlug(slug);
      if (id === null) throw new Error(`No race at ${slug}`);
      return racePool(pg, url, id);
    })();
    pools.set(key, opening);
    opening.catch(() => pools.delete(key));
  }
  return await opening;
}

/**
 * The server's own connections (hosted): races list, accounts, sign-in and
 * sessions. Not a race's connections, so row-level security doesn't apply:
 * code using these must name the race itself.
 */
export async function serverPool(): Promise<Pool> {
  const url = postgresUrl();
  if (!url || !hosted()) throw new Error('The server pool is for the hosted version (DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES)');
  return await admin(url);
}

async function admin(url: string): Promise<Pool> {
  const pg = await setUpServer(url);
  if (!adminPool) {
    adminPool = new pg.Pool({ connectionString: url, max: 6, idleTimeoutMillis: 10_000 });
    adminPool.on('error', () => { /* a dropped idle connection; the next query opens another */ });
  }
  return adminPool;
}

/** The hosted race at this address, or null. */
export async function raceIdForSlug(slug: string): Promise<number | null> {
  return (await raceForSlug(slug))?.id ?? null;
}

/** The hosted race at /<slug>/ and whether it's approved; null if there's none (or not hosted). */
export interface HostedRace { id: number; status: RaceStatus; timeZone: string; maxRacers: number; maxMediaMb: number }

export async function raceForSlug(slug: string): Promise<HostedRace | null> {
  const url = postgresUrl();
  if (!url || !hosted()) return null;
  const now = Date.now();
  const known = slugs.get(slug);
  if (known) {
    if (known.until > now) return known.race;
    slugs.delete(slug);
  }
  const row = (await (await admin(url)).query(`SELECT race_id, status, time_zone, max_racers, max_media_mb FROM ${DATA_SCHEMA}.races WHERE slug = $1`, [slug])).rows[0];
  const race = row ? { id: Number(row.race_id), status: row.status as RaceStatus, timeZone: row.time_zone as string, maxRacers: Number(row.max_racers), maxMediaMb: Number(row.max_media_mb) } : null;
  if (slugs.size >= MAX_SLUG_CACHE) {
    for (const [k, v] of slugs) {
      if (v.until <= now) slugs.delete(k);
    }
    if (slugs.size >= MAX_SLUG_CACHE) {
      const oldest = slugs.keys().next().value;
      if (oldest !== undefined) slugs.delete(oldest);
    }
  }
  slugs.set(slug, { race, until: now + SLUG_CACHE_MS });
  return race;
}

/** Forgets what's known about an address (its race was approved, declined or made). */
export function forgetSlug(slug: string): void {
  slugs.delete(slug);
}

/** Forgets a race's address and its open connections' entry (the race moved or is gone; idle connections close by themselves). */
export function forgetRace(slug: string): void {
  slugs.delete(slug);
  pools.delete(hostedRaceKey(slug));
}

const MAX_SLUG_CACHE = 5_000;
/** Addresses looked up lately (every request asks), and whether they are races. */
const slugs = new Map<string, { race: HostedRace | null; until: number }>();

/** Sets a hosted race's time zone (an IANA name; '' for the server's). */
export async function setRaceTimeZone(raceId: number, timeZone: string): Promise<void> {
  const url = postgresUrl();
  if (!url || !hosted()) return;
  const row = (await (await admin(url)).query(`UPDATE ${DATA_SCHEMA}.races SET time_zone = $2 WHERE race_id = $1 RETURNING slug`, [raceId, timeZone])).rows[0];
  if (row?.slug) slugs.delete(row.slug);
}

export interface RaceRetentionRow {
  raceDate: string;
  extendedAt: string | null;
  warnedAt: string | null;
  cleanedAt: string | null;
}

function dateYmd(d: Date | string | null | undefined): string {
  if (!d) return '';
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

/** Reads a hosted race's race date and retention timestamps. */
export async function raceRetentionInfo(raceId: number): Promise<RaceRetentionRow | null> {
  const url = postgresUrl();
  if (!url || !hosted()) return null;
  const row = (await (await admin(url)).query(
    `SELECT race_date, retention_extended_at, retention_warned_at, retention_cleaned_at FROM ${DATA_SCHEMA}.races WHERE race_id = $1`,
    [raceId],
  )).rows[0] as { race_date: Date | string | null; retention_extended_at: Date | null; retention_warned_at: Date | null; retention_cleaned_at: Date | null } | undefined;
  if (!row) return null;
  return {
    raceDate: dateYmd(row.race_date),
    extendedAt: row.retention_extended_at ? row.retention_extended_at.toISOString() : null,
    warnedAt: row.retention_warned_at ? row.retention_warned_at.toISOString() : null,
    cleanedAt: row.retention_cleaned_at ? row.retention_cleaned_at.toISOString() : null,
  };
}

/** Sets a hosted race's race_date (YYYY-MM-DD, or ''/null to clear); clears warned_at if the date moved. */
export async function setRaceDate(raceId: number, raceDate: string | null): Promise<void> {
  const url = postgresUrl();
  if (!url || !hosted()) return;
  const val = raceDate && /^\d{4}-\d{2}-\d{2}$/.test(raceDate) ? raceDate : null;
  await (await admin(url)).query(
    `UPDATE ${DATA_SCHEMA}.races SET race_date = $2, retention_warned_at = NULL WHERE race_id = $1`,
    [raceId, val],
  );
}

/** Uses the race's one-time 30-day retention extension; returns true if applied, false if already extended/cleaned/no date. */
export async function extendRaceRetention(raceId: number): Promise<boolean> {
  const url = postgresUrl();
  if (!url || !hosted()) return false;
  const res = await (await admin(url)).query(
    `UPDATE ${DATA_SCHEMA}.races SET retention_extended_at = now(), retention_warned_at = NULL
     WHERE race_id = $1 AND race_date IS NOT NULL AND retention_extended_at IS NULL AND retention_cleaned_at IS NULL`,
    [raceId],
  );
  return (res.rowCount ?? 0) > 0;
}
const SLUG_CACHE_MS = 10_000;

/**
 * Makes a hosted race at /<slug>/: the race schema and a new race's
 * settings, with its folders (photos, videos, logs) under folder. The
 * race-file path, if given, fills it from that file instead.
 */
export async function createHostedRace(slug: string, options: {
  folder?: string; settings?: [string, string][]; fromFile?: string;
  /** No tables' rows at all (a race set up later, as by the set-up page). */
  empty?: boolean;
  /** Tests: opening this race file opens this race. */
  alias?: string;
  /** Requested by an account: pending until the site admin approves it. */
  request?: { name: string; club: string; date: string; expectedRacers: number | null; note: string; by: number; timeZone: string };
} = {}): Promise<PgDb> {
  const url = postgresUrl();
  if (!url || !hosted()) throw new Error('Hosted races need DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES');
  const pg = await setUpServer(url);
  const r = options.request;
  const made = await (await admin(url)).query(r
    ? `INSERT INTO ${DATA_SCHEMA}.races (slug, path_key, status, name, club, race_date, expected_racers, note, requested_by, time_zone)
       VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9) RETURNING race_id`
    : `INSERT INTO ${DATA_SCHEMA}.races (slug, path_key) VALUES ($1, $2) RETURNING race_id`,
  r ? [slug, hostedRaceKey(slug), r.name, r.club, r.date, r.expectedRacers, r.note, r.by, r.timeZone] : [slug, hostedRaceKey(slug)]);
  const db = racePool(pg, url, Number(made.rows[0].race_id));
  pools.set(hostedRaceKey(slug), Promise.resolve(db));
  slugs.delete(slug);
  const alias = options.alias ?? options.fromFile;
  // Opening that file now opens this race (tests seed and read the race the server uses)
  if (alias) pools.set(schemaFor(alias), Promise.resolve(db));
  if (options.fromFile) {
    await copyFromSqlite(db, options.fromFile);
    // Its photo, video and log folders become the hosted race's own (its media are kept only there)
    if (options.folder) {
      const folder = options.folder;
      await db.transaction(async () => {
        for (const [key, sub] of RACE_FOLDERS) {
          mkdirSync(join(folder, sub), { recursive: true });
          await db.run('DELETE FROM RaceInfo WHERE itemkey = :key', { key });
          await db.run('INSERT INTO RaceInfo (itemkey, itemvalue) VALUES (:key, :value)', { key, value: join(folder, sub) });
        }
      });
    }
  } else if (!options.empty) {
    await db.transaction(async () => {
      for (const stmt of SQL_SCRIPTS.schema!) await db.exec(stmt);
      for (const [key, value] of options.settings ?? []) {
        await db.run('INSERT INTO RaceInfo (itemkey, itemvalue) VALUES (:key, :value)', { key, value });
      }
    });
  }
  return db;
}

const pools = new Map<string, Promise<PgDb>>();

/** A race's folder settings and the folders they name in it (as a new race's are made). */
const RACE_FOLDERS: [string, string][] = [
  ['photo-directory', 'racers'], ['car-photo-directory', 'cars'], ['video-directory', 'videos'], ['logs-directory', 'logs'],
];

/** The schema for the race file at path; a replaced file (a new race) gets a new schema. */
export function schemaFor(path: string): string {
  let identity = 'missing';
  try {
    const st = statSync(path);
    identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  } catch { /* not made yet */ }
  return `race_${createHash('sha256').update(`${path}\0${identity}`).digest('hex').slice(0, 20)}`;
}

/** A new, empty race schema on the Postgres server (for tests); null without DERBYNEXT_POSTGRES. */
export async function scratchPgRace(): Promise<PgDb | null> {
  const url = postgresUrl();
  if (!url) return null;
  return await pgRace(url, `scratch:${randomUUID()}`);
}

async function pgRace(url: string, path: string): Promise<PgDb> {
  const schema = schemaFor(path);
  let opening = pools.get(schema);
  if (!opening) {
    opening = hosted() ? openShared(url, path, schema) : openSchema(url, path, schema);
    pools.set(schema, opening);
    opening.catch(() => pools.delete(schema));
  }
  return await opening;
}

let setUp: Promise<void> | null = null;

/** Once per process: what every Postgres race needs (and, when hosted, the shared tables). */
async function setUpServer(url: string): Promise<typeof import('pg').default> {
  const { default: pg } = await import('pg');
  configureTypes(pg.types);
  setUp ??= (async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      await admin.query('CREATE EXTENSION IF NOT EXISTS citext');
      for (const sql of SQLITE_FUNCTIONS) await admin.query(sql);
      if (hosted()) await ensureSharedSchema(admin, { rebuild: process.env.DERBYNEXT_PG_REBUILD === '1' });
    } finally {
      await admin.end();
    }
  })();
  setUp.catch(() => { setUp = null; });
  await setUp;
  return pg;
}

let adminPool: Pool | null = null;

/**
 * A race in the shared tables: the race for this path (made, and filled from
 * the race file if there is one, the first time), on connections set to it
 * that use DerbyNext's own database role, so row-level security applies.
 */
async function openShared(url: string, path: string, key: string): Promise<PgDb> {
  const pg = await setUpServer(url);
  const pool = await admin(url);
  const made = await pool.query(
    `INSERT INTO ${DATA_SCHEMA}.races (path_key) VALUES ($1) ON CONFLICT (path_key) DO NOTHING RETURNING race_id`, [key]);
  const raceId = Number(made.rows[0]?.race_id
    ?? (await pool.query(`SELECT race_id FROM ${DATA_SCHEMA}.races WHERE path_key = $1`, [key])).rows[0].race_id);
  const db = racePool(pg, url, raceId);
  if (made.rowCount) await copyFromSqlite(db, path);
  return db;
}

let sharedRacePool: Pool | null = null;

/**
 * Shared connection pool for all hosted races (as DerbyNext's own role, so
 * row-level security applies). PgDb sets derby.race_id locally per transaction
 * so dozens of active races share one small pool instead of opening a pool each.
 */
function racePool(pg: typeof import('pg').default, url: string, raceId: number): PgDb {
  if (!sharedRacePool) {
    sharedRacePool = new pg.Pool({
      connectionString: url,
      max: Number(process.env.DERBYNEXT_PG_MAX) || 10,
      idleTimeoutMillis: 10_000,
      options: `-c search_path=${VIEW_SCHEMA},public -c role=${APP_ROLE}`,
    });
    sharedRacePool.on('error', () => { /* a dropped idle connection; the next query opens another */ });
  }
  return new PgDb(sharedRacePool, VIEW_SCHEMA, raceId);
}

/** Fast DB connectivity probe for /_derbynext/health in hosted mode. */
export async function checkDbHealth(timeoutMs = 2000): Promise<boolean> {
  const url = postgresUrl();
  if (!url) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    const pool = await admin(url);
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('health check timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Cleanly closes shared Postgres pools and cached SQLite handles on process shutdown. */
export async function closeRaceDbs(): Promise<void> {
  closeSqliteDbs();
  const closing: Promise<unknown>[] = [];
  if (adminPool) {
    closing.push(adminPool.end().catch(() => {}));
    adminPool = null;
  }
  if (sharedRacePool) {
    closing.push(sharedRacePool.end().catch(() => {}));
    sharedRacePool = null;
  }
  await Promise.all(closing);
}

async function openSchema(url: string, path: string, schema: string): Promise<PgDb> {
  const pg = await setUpServer(url);
  const pool: Pool = new pg.Pool({ connectionString: url, max: 4, options: `-c search_path=${schema},public` });
  pool.on('error', () => { /* a dropped idle connection; the next query opens another */ });
  const db = new PgDb(pool, schema);
  const made = await pool.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [schema]);
  if (made.rowCount === 0) await copyFromSqlite(db, path);
  return db;
}

/**
 * SQLite's SUM() of doubles, step for step (its func.c, kahanBabuskaNeumaierStep): a running sum
 * and its error, added at the end. Postgres' own SUM() adds them plainly and can differ in the
 * last digit.
 */
const SQLITE_FUNCTIONS = [
  `CREATE OR REPLACE FUNCTION public.sqlite_sum_step(state DOUBLE PRECISION[], x DOUBLE PRECISION)
   RETURNS DOUBLE PRECISION[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
     SELECT CASE WHEN x IS NULL THEN state ELSE ARRAY[
       state[1] + x,
       state[2] + CASE WHEN abs(state[1]) > abs(x) THEN (state[1] - (state[1] + x)) + x ELSE (x - (state[1] + x)) + state[1] END,
       state[3] + 1] END
   $$`,
  `CREATE OR REPLACE FUNCTION public.sqlite_sum_final(state DOUBLE PRECISION[])
   RETURNS DOUBLE PRECISION LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
     SELECT CASE WHEN state[3] = 0 THEN NULL ELSE state[1] + state[2] END
   $$`,
  `CREATE OR REPLACE AGGREGATE public.sqlite_sum(DOUBLE PRECISION) (
     SFUNC = public.sqlite_sum_step, STYPE = DOUBLE PRECISION[], FINALFUNC = public.sqlite_sum_final, INITCOND = '{0,0,0}')`,
];

/** Counts and sums as numbers, and times as the text SQLite would give. */
function configureTypes(types: typeof import('pg').types): void {
  const number = (v: string) => Number(v);
  types.setTypeParser(20, number); // int8: COUNT(*), SUM of integers
  types.setTypeParser(1700, number); // numeric: AVG, SUM
}

/** Makes the schema and fills it from the race file: tables, indexes and rows, as they are. */
async function copyFromSqlite(db: PgDb, path: string): Promise<void> {
  let file: DatabaseSync | null = null;
  try { statSync(path); file = new DatabaseSync(path, { readOnly: true }); } catch { /* a race not made yet: an empty schema */ }
  await db.transaction(async () => {
    await db.exec(`CREATE SCHEMA IF NOT EXISTS ${db.schema}`);
    if (!file) return;
    const objects = file.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'index', rowid").all() as
      { type: string; name: string; tbl_name: string; sql: string }[];
    for (const o of objects) {
      if (o.type === 'table') {
        await db.exec(o.sql);
        const rows = file.prepare(`SELECT * FROM "${o.name}"`).all() as Record<string, unknown>[];
        for (const row of rows) {
          const columns = Object.keys(row);
          await db.run(`INSERT INTO ${o.name} (${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`,
            Object.fromEntries(columns.map((c) => [c, row[c] as string | number | null])));
        }
      } else if (o.type === 'index') {
        await db.exec(o.sql.replace(/`/g, ''));
      }
    }
  });
  file?.close();
}
