// The race database behind one interface: TypedDb's queries are written once
// and run on SQLite (SqliteDb, the local DerbyNext) or Postgres (PgDb, the
// hosted version). SQL passed to it sticks to what both understand: :name
// parameters, no datetime('now'), new ids through RETURNING, and table checks
// through tableExists().

import { currentRace } from '../http/race-context.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type SqlValue = string | number | bigint | Uint8Array | null;
export type SqlParams = Record<string, SqlValue | boolean | undefined> | (SqlValue | boolean | undefined)[];
export type Dialect = 'sqlite' | 'postgres';

/**
 * Settings snapshots (db/settings.ts) open on each connection, so a write
 * to RaceInfo made any way at all keeps them right: SQL that changes it
 * refreshes them; Settings' own writes (marked SETTINGS_WRITE) update them
 * directly.
 */
export type RaceInfoRow = { itemkey: string; itemvalue: string | null };
export interface SettingsSnapshot { refresh(rows: RaceInfoRow[]): void; changed(key: string, value: string | undefined): void }
const snapshotsOf = new WeakMap<object, Set<WeakRef<SettingsSnapshot>>>();
export const SETTINGS_WRITE = '/* settings */ ';
const changesRaceInfo = (sql: string) => !sql.startsWith(SETTINGS_WRITE) && /\bRaceInfo\b/i.test(sql)
  && /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|CREATE)\b/i.test(sql);

/** The time now as SQL text ('YYYY-MM-DD HH:MM:SS'), in timeZone or this computer's, as SQLite's datetime('now', 'localtime'). */
export function sqlDateTime(when: Date = new Date(), timeZone: string | undefined = currentRace()?.timeZone || undefined): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(when).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

export abstract class TypedDb {
  abstract readonly dialect: Dialect;
  /** What every TypedDb on the same connection (or race) shares: keys the settings snapshots. */
  protected abstract readonly connection: object;

  abstract all<T extends Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]>;
  abstract one<T extends Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T | undefined>;
  abstract run(sql: string, params?: SqlParams): Promise<{ changes: number }>;
  abstract exec(sql: string): Promise<void>;
  /** Runs fn in a transaction: all of it, or (if it throws) none of it. Inside one, just runs fn. */
  abstract transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Whether the race has this table. */
  abstract tableExists(name: string): Promise<boolean>;
  /** Names this race's data, to key things kept in memory per race (a file path, or a Postgres schema). */
  abstract location(): Promise<string>;
  /** The race's database file, when it is one (SQLite); null otherwise. */
  abstract file(): Promise<string | null>;

  async value<T = unknown>(sql: string, params: SqlParams = {}): Promise<T | undefined> {
    const row = await this.one<Record<string, unknown>>(sql, params);
    if (!row) return undefined;
    const first = Object.values(row)[0];
    return first === null || first === undefined ? undefined : (first as T);
  }

  /** Keeps a settings snapshot in step with this connection's writes. */
  track(snapshot: SettingsSnapshot): void {
    let set = snapshotsOf.get(this.connection);
    if (!set) snapshotsOf.set(this.connection, set = new Set());
    set.add(new WeakRef(snapshot));
  }

  /** Every live snapshot on this connection. */
  snapshots(): SettingsSnapshot[] {
    const set = snapshotsOf.get(this.connection);
    if (!set) return [];
    const live: SettingsSnapshot[] = [];
    for (const ref of set) {
      const s = ref.deref();
      if (s) live.push(s);
      else set.delete(ref);
    }
    return live;
  }

  /** After SQL that changed RaceInfo: RaceInfo is read once, for every snapshot. */
  protected async afterWrite(sql: string): Promise<void> {
    if (!changesRaceInfo(sql)) return;
    const snapshots = this.snapshots();
    if (snapshots.length === 0) return;
    let rows: RaceInfoRow[] = [];
    try {
      rows = await this.all<RaceInfoRow>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid');
    } catch {
      // No RaceInfo for the moment (a restore drops and makes it again): no settings
    }
    for (const s of snapshots) s.refresh(rows);
  }

  /** After all() or one(): only a write that returns rows (INSERT … RETURNING) can change RaceInfo. */
  protected async afterQuery(sql: string): Promise<void> {
    if (/^\s*(\/\*.*?\*\/\s*)?(INSERT|UPDATE|DELETE)\b/i.test(sql)) await this.afterWrite(sql);
  }
}

function toSqlInput(v: SqlValue | boolean | undefined): SQLInputValue {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

function bindParams(params: SqlParams): Record<string, SQLInputValue> | SQLInputValue[] {
  if (Array.isArray(params)) return params.map(toSqlInput);
  const out: Record<string, SQLInputValue> = {};
  for (const [k, v] of Object.entries(params)) {
    out[k.startsWith(':') ? k : `:${k}`] = toSqlInput(v);
  }
  return out;
}

/**
 * One connection's turn-taking: a transaction holds the connection across
 * its awaits, and queries from anything else wait until it ends (they'd
 * otherwise land inside it). Shared by every SqliteDb on the connection.
 */
interface Turns { active: symbol | null; done: Promise<void> }
const turnsOf = new WeakMap<DatabaseSync, Turns>();
const inTransaction = new AsyncLocalStorage<symbol>();

/** A race in a SQLite file, through Node's built-in driver. */
export class SqliteDb extends TypedDb {
  readonly dialect = 'sqlite';
  readonly db: DatabaseSync;
  protected readonly connection: object;
  readonly #turns: Turns;

  constructor(db: DatabaseSync) {
    super();
    this.db = db;
    this.connection = db;
    let turns = turnsOf.get(db);
    if (!turns) turnsOf.set(db, turns = { active: null, done: Promise.resolve() });
    this.#turns = turns;
  }

  /** Whether another caller's transaction holds the connection. */
  #busy(): boolean {
    return this.#turns.active !== null && this.#turns.active !== inTransaction.getStore();
  }

  // Each method checks #busy() and then runs its statement with no await in
  // between, so nothing can start a transaction in the gap.

  async all<T extends Record<string, unknown>>(sql: string, params: SqlParams = {}): Promise<T[]> {
    while (this.#busy()) await this.#turns.done;
    const stmt = this.db.prepare(sql);
    const bound = bindParams(params);
    const rows = Array.isArray(bound) ? stmt.all(...bound) : stmt.all(bound);
    await this.afterQuery(sql);
    return rows as T[];
  }

  async one<T extends Record<string, unknown>>(sql: string, params: SqlParams = {}): Promise<T | undefined> {
    while (this.#busy()) await this.#turns.done;
    const stmt = this.db.prepare(sql);
    const bound = bindParams(params);
    const row = Array.isArray(bound) ? stmt.get(...bound) : stmt.get(bound);
    await this.afterQuery(sql);
    return row as T | undefined;
  }

  async run(sql: string, params: SqlParams = {}): Promise<{ changes: number }> {
    while (this.#busy()) await this.#turns.done;
    const stmt = this.db.prepare(sql);
    const bound = bindParams(params);
    const result = Array.isArray(bound) ? stmt.run(...bound) : stmt.run(bound);
    await this.afterWrite(sql);
    return { changes: Number(result.changes) };
  }

  async exec(sql: string): Promise<void> {
    while (this.#busy()) await this.#turns.done;
    this.db.exec(sql);
    await this.afterWrite(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#turns.active && this.#turns.active === inTransaction.getStore()) return await fn();
    while (this.#busy()) await this.#turns.done;
    const token = Symbol('transaction');
    let finish!: () => void;
    this.#turns.active = token;
    this.#turns.done = new Promise<void>((resolve) => { finish = resolve; });
    try {
      return await inTransaction.run(token, async () => {
        this.db.exec('BEGIN');
        try {
          const result = await fn();
          this.db.exec('COMMIT');
          return result;
        } catch (err) {
          try { this.db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
          throw err;
        }
      });
    } finally {
      this.#turns.active = null;
      finish();
    }
  }

  async tableExists(name: string): Promise<boolean> {
    return await this.one<{ x: number }>(
      "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = :name COLLATE NOCASE", { name },
    ) !== undefined;
  }

  async location(): Promise<string> {
    return await this.file() ?? '';
  }

  async file(): Promise<string | null> {
    const main = (await this.all<{ name: string; file: string }>('PRAGMA database_list')).find((d) => d.name === 'main');
    return main?.file || null;
  }
}

export async function tableExists(db: TypedDb, name: string): Promise<boolean> {
  return await db.tableExists(name);
}
