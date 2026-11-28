// The race database on Postgres (the hosted version). The SQL DerbyNext
// writes is shared with SQLite (see typed-db.ts); what differs is converted
// here, as it runs:
// - :name (and ?) parameters become $1, $2, …
// - `backticks` around names are dropped (names stay unquoted, so Postgres
//   folds them to lower case, as the tables were made)
// - LIKE becomes ILIKE (SQLite's LIKE ignores case)
// - aliases come back in the case the SQL spelled them, as SQLite gives them
//   (Postgres folds an unquoted "AS carNumber" to carnumber)
// - CREATE TABLE gets the types that mirror SQLite's: integer ids that number
//   themselves, 64-bit like SQLite's, TEXT for VARCHAR/DATETIME/TIMESTAMP (SQLite keeps them as
//   text), DOUBLE PRECISION, and citext for COLLATE NOCASE columns
// - booleans come back as 1/0 and counts as numbers, as SQLite gives them
// - ORDER BY puts NULLs where SQLite does (first going up)
// - transactions in a race run one at a time (an advisory lock), as on SQLite.
// Each PgDb works in one Postgres schema (until races share tables, step 3).

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { type SqlParams, type SqlValue, TypedDb } from './typed-db.ts';

type Value = SqlValue | boolean | undefined;

/** One pass over the SQL, outside strings, quoted names and comments. */
export function convertSql(sql: string, params: SqlParams): { text: string; values: unknown[]; names: Map<string, string> } {
  const values: unknown[] = [];
  const named = new Map<string, number>();
  const names = new Map<string, string>();
  let positional = 0;
  let out = '';
  let afterAs = false;
  const bind = (v: Value) => {
    values.push(v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'bigint' ? v.toString() : v);
    return `$${values.length}`;
  };
  const list = Array.isArray(params) ? params : null;
  const record = Array.isArray(params) ? null : params;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === "'") {
      const end = endOfQuoted(sql, i, "'");
      out += sql.slice(i, end);
      i = end;
    } else if (c === '"') {
      const end = endOfQuoted(sql, i, '"');
      out += sql.slice(i, end);
      i = end;
    } else if (c === '`') {
      i++;
    } else if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end < 0 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop;
    } else if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end < 0 ? sql.length : end + 2;
      out += sql.slice(i, stop);
      i = stop;
    } else if (c === ':' && next === ':') {
      out += '::';
      i += 2;
    } else if (c === ':' && next !== undefined && /[A-Za-z_]/.test(next)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i + 1))!;
      const name = m[0];
      let n = named.get(name);
      if (n === undefined) {
        const v = record ? (record[name] ?? record[`:${name}`]) : undefined;
        bind(v);
        n = values.length;
        named.set(name, n);
      }
      out += `$${n}`;
      i += 1 + name.length;
    } else if (c === '?') {
      out += bind(list ? list[positional++] : undefined);
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))!;
      const word = m[0];
      if (/^like$/i.test(word)) out += 'ILIKE';
      else {
        out += word;
        // SQLite names a result column by its alias as written (bare columns by their declared, lower-case name)
        if (afterAs && word !== word.toLowerCase()) names.set(word.toLowerCase(), word);
      }
      afterAs = /^as$/i.test(word);
      i += word.length;
      continue;
    } else {
      out += c;
      i++;
      if (!/\s/.test(c)) afterAs = false;
      continue;
    }
    afterAs = false;
  }
  return { text: out, values, names };
}

/**
 * SQLite sorts NULLs first going up and last going down; Postgres the other way round.
 * Each ORDER BY item gets NULLS FIRST or NULLS LAST to match (strings, names and nesting respected).
 */
export function sqliteNullOrder(sql: string): string {
  let out = '';
  // Each open ORDER BY: the paren depth it's at, and the item being read
  const open: { depth: number; item: string }[] = [];
  let depth = 0;
  const emit = (text: string) => {
    if (open.length) open[open.length - 1]!.item += text;
    else out += text;
  };
  const here = () => open.length > 0 && open[open.length - 1]!.depth === depth;
  /** Ends the innermost ORDER BY's current item, with its NULLS. */
  const finishItem = () => {
    const ctx = open[open.length - 1]!;
    const t = ctx.item.trimEnd();
    const tail = ctx.item.slice(t.length);
    ctx.item = '';
    const done = t.trim() === '' || /\bNULLS\s+(FIRST|LAST)$/i.test(t) ? t
      : `${t} ${/\bDESC$/i.test(t) ? 'NULLS LAST' : 'NULLS FIRST'}`;
    emit(done + tail);
  };
  /** Ends the innermost ORDER BY (its text goes to the one around it, or out). */
  const close = () => {
    const ctx = open[open.length - 1]!;
    const t = ctx.item.trimEnd();
    const tail = ctx.item.slice(t.length);
    const done = t.trim() === '' || /\bNULLS\s+(FIRST|LAST)$/i.test(t) ? t
      : `${t} ${/\bDESC$/i.test(t) ? 'NULLS LAST' : 'NULLS FIRST'}`;
    open.pop();
    emit(done + tail);
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === "'" || c === '"') {
      const end = endOfQuoted(sql, i, c);
      emit(sql.slice(i, end));
      i = end;
      continue;
    }
    if (c === '(') {
      emit(c);
      depth++;
      i++;
      continue;
    }
    if (c === ')') {
      while (here()) close();
      depth--;
      emit(c);
      i++;
      continue;
    }
    if ((c === ',') && here()) {
      finishItem();
      emit(c);
      i++;
      continue;
    }
    if (c === ';' && here()) {
      while (here()) close();
      emit(c);
      i++;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))?.[0];
    if (word) {
      const prev = sql[i - 1];
      const startsWord = prev === undefined || !/[A-Za-z0-9_$.]/.test(prev);
      if (startsWord && here() && /^(LIMIT|OFFSET|UNION|EXCEPT|INTERSECT|FOR|RETURNING)$/i.test(word)) {
        close();
        emit(word);
        i += word.length;
        continue;
      }
      const by = startsWord ? /^ORDER\s+BY\b/i.exec(sql.slice(i)) : null;
      if (by) {
        if (here()) close();
        emit(by[0]);
        open.push({ depth, item: '' });
        i += by[0].length;
        continue;
      }
      emit(word);
      i += word.length;
      continue;
    }
    emit(c);
    i++;
  }
  while (open.length) close();
  return out;
}

function endOfQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) i += 2;
      else return i + 1;
    } else i++;
  }
  return sql.length;
}

/** SQLite's CREATE TABLE, with the column types that mirror it in Postgres. */
export function translateDdl(sql: string): string {
  if (!/^\s*(CREATE\s+TABLE|ALTER\s+TABLE\s+\w+\s+ADD)\b/i.test(sql)) return sql;
  return sql
    .replace(/`/g, '')
    .replace(/\bINTEGER\s+PRIMARY\s+KEY(\s+AUTOINCREMENT)?\b/gi, 'INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY')
    .replace(/\b(?:VARCHAR|CHAR)\s*\(\s*\d+\s*\)((?:\s+(?:NOT\s+NULL|NULL|UNIQUE|DEFAULT\s+'[^']*'))*)\s+COLLATE\s+NOCASE\b/gi, 'CITEXT$1')
    .replace(/\bTEXT((?:\s+(?:NOT\s+NULL|NULL|UNIQUE|DEFAULT\s+'[^']*'))*)\s+COLLATE\s+NOCASE\b/gi, 'CITEXT$1')
    .replace(/\b(?:VARCHAR|CHAR)\s*\(\s*\d+\s*\)/gi, 'TEXT')
    .replace(/\b(?:DATETIME|TIMESTAMP)\b/gi, 'TEXT')
    .replace(/\bDOUBLE(?!\s+PRECISION)\b/gi, 'DOUBLE PRECISION')
    .replace(/\bTINYINT\s*\(\s*\d+\s*\)/gi, 'INTEGER')
    // SQLite's integers are 64-bit (check-in times are milliseconds)
    .replace(/\bINTEGER\b/gi, 'BIGINT');
}

/** Field names as the SQL spelled them; booleans as 1/0. */
function rowsOf(result: QueryResult, names: Map<string, string>): Record<string, unknown>[] {
  const fields = result.fields.map((f) => names.get(f.name) ?? f.name);
  const plain = fields.every((f, i) => f === result.fields[i]!.name);
  return result.rows.map((row: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    result.fields.forEach((f, i) => {
      const v = row[f.name];
      out[plain ? f.name : fields[i]!] = typeof v === 'boolean' ? (v ? 1 : 0) : v;
    });
    return out;
  });
}

/** With DERBYNEXT_PG_DEBUG set, each statement Postgres refuses is written to stderr (with the SQL it came from). */
async function logged(runner: Pool | PoolClient, text: string, values: unknown[], sql: string): Promise<QueryResult> {
  try {
    return await runner.query({ text, values });
  } catch (err) {
    if (process.env.DERBYNEXT_PG_DEBUG) console.error(`PG-FAIL ${(err as Error).message} :: ${sql.replace(/\s+/g, ' ').slice(0, 400)} :: ${JSON.stringify(values).slice(0, 200)}`);
    throw err;
  }
}

interface Held { key: object; client: PoolClient }
const held = new AsyncLocalStorage<Held>();
const keys = new Map<string, object>();
const MAX_KEYS = 2000;

const EMPTY = { rows: [], fields: [], rowCount: 0, command: '', oid: 0 } as unknown as QueryResult;

/**
 * A race on Postgres. Either in a schema of its own (schema-per-race), or
 * (raceId given) in the hosted version's shared tables (db/shared-schema.ts),
 * where the pool's connections are set to that race: their views and
 * row-level security show only its rows. There, statements that make or drop
 * tables act on the race's rows instead: DROP TABLE empties the race's table,
 * and CREATE TABLE, CREATE INDEX and ALTER TABLE leave the shared tables as
 * they are (every race has every table).
 */
export class PgDb extends TypedDb {
  readonly dialect = 'postgres';
  readonly pool: Pool;
  readonly schema: string;
  readonly raceId: number | null;
  protected readonly connection: object;
  /** Each table's self-numbering id column (or null), for INSERTs that give ids. */
  readonly #identity = new Map<string, string | null>();

  constructor(pool: Pool, schema: string, raceId: number | null = null) {
    super();
    this.pool = pool;
    this.schema = schema;
    this.raceId = raceId;
    const name = raceId === null ? schema : `race:${raceId}`;
    let key = keys.get(name);
    if (!key) {
      if (keys.size >= MAX_KEYS) {
        const oldest = keys.keys().next().value;
        if (oldest !== undefined) keys.delete(oldest);
      }
      keys.set(name, key = {});
    }
    this.connection = key;
  }

  /** What a statement that makes or drops tables does in the shared tables: the SQL to run instead, or null for nothing. */
  #sharedDdl(sql: string): { instead: string | null } | null {
    const drop = /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?`?(\w+)`?\s*$/i.exec(sql);
    if (drop) return { instead: `DELETE FROM ${drop[1]}` };
    if (/^\s*(CREATE\s+(TABLE|(UNIQUE\s+)?INDEX|SCHEMA)|ALTER\s+TABLE|DROP\s+INDEX)\b/i.test(sql)) return { instead: null };
    return null;
  }

  /** Runs one statement, on this race's transaction if one is open here. */
  async #execute(sql: string, params: SqlParams): Promise<{ result: QueryResult; names: Map<string, string>; changes: number }> {
    if (this.raceId !== null) {
      const ddl = this.#sharedDdl(sql);
      if (ddl) {
        if (ddl.instead === null) return { result: EMPTY, names: new Map(), changes: 0 };
        // Emptying the race's table isn't a change SQLite's changes() counts (a DROP isn't)
        const table = /DELETE FROM (\w+)/.exec(ddl.instead)![1]!;
        if (await this.tableExists(table)) await this.#raw(ddl.instead, []);
        return { result: EMPTY, names: new Map(), changes: 0 };
      }
    }
    const insert = /^\s*(?:\/\*.*?\*\/\s*)?INSERT\s+INTO\s+`?(\w+)`?/i.exec(sql);
    const id = insert ? await this.#identityOf(insert[1]!.toLowerCase()) : null;
    if (id && !this.#inTransaction()) return await this.transaction(async () => await this.#execute(sql, params));
    // SQLite numbers a new row one past the largest id there now (ids of deleted rows at the end come back)
    if (id && this.raceId !== null) await this.#raw('DELETE FROM derby_data.id_counters WHERE name = $1', [insert![1]!.toLowerCase()]);
    else if (id) await this.#raw(`SELECT setval(pg_get_serial_sequence('${insert![1]!.toLowerCase()}', '${id}'), COALESCE((SELECT MAX(${id}) FROM ${insert![1]}), 0) + 1, false)`, []);
    const converted = convertSql(translateDdl(sql), params);
    const { values, names } = converted;
    const text = sqliteNullOrder(converted.text);
    const result = await this.#runQuery(text, values, sql);
    if (process.env.DERBYNEXT_PG_UNORDERED && (result.rowCount ?? 0) > 1 && /^\s*(SELECT|INSERT[\s\S]*\bSELECT)\b/i.test(sql) && !/\bORDER\s+BY\b/i.test(sql)) {
      console.error(`PG-UNORDERED ${sql.replace(/\s+/g, ' ').slice(0, 300)}`);
    }
    const ddl = /^\s*(?:DROP|ALTER|CREATE)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?`?(\w+)/i.exec(sql);
    if (ddl) this.#identity.delete(ddl[1]!.toLowerCase());
    // Like SQLite's changes(): rows changed by the latest INSERT, UPDATE or DELETE
    const changes = /^\s*(\/\*.*?\*\/\s*)?(INSERT|UPDATE|DELETE)\b/i.test(sql) ? (result.rowCount ?? 0) : 0;
    return { result, names, changes };
  }

  #inTransaction(): boolean {
    const mine = held.getStore();
    return mine !== undefined && mine.key === this.connection;
  }

  /** Runs a query on the active transaction client, or (for hosted races) in a short transaction scoped to this raceId. */
  async #runQuery(text: string, values: unknown[], sql?: string): Promise<QueryResult> {
    const mine = held.getStore();
    if (mine && mine.key === this.connection) {
      return sql ? await logged(mine.client, text, values, sql) : await mine.client.query({ text, values });
    }
    if (this.raceId === null) {
      return sql ? await logged(this.pool, text, values, sql) : await this.pool.query({ text, values });
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config(\'derby.race_id\', $1, true)', [String(this.raceId)]);
      const result = sql ? await logged(client, text, values, sql) : await client.query({ text, values });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* ignore rollback errors */ }
      throw err;
    } finally {
      client.release();
    }
  }

  /** The table's self-numbering id column, or null. */
  async #identityOf(table: string): Promise<string | null> {
    if (!this.#identity.has(table) && this.raceId !== null) {
      const rows = await this.#raw('SELECT id_column FROM derby_data.race_tables WHERE name = $1', [table]);
      this.#identity.set(table, (rows[0]?.id_column as string | undefined) ?? null);
    }
    if (!this.#identity.has(table)) {
      const rows = await this.#raw(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND is_identity = \'YES\'',
        [table],
      );
      this.#identity.set(table, (rows[0]?.column_name as string | undefined) ?? null);
    }
    return this.#identity.get(table) ?? null;
  }

  async #raw(text: string, values: unknown[]): Promise<Record<string, unknown>[]> {
    return (await this.#runQuery(text, values)).rows;
  }

  async all<T extends Record<string, unknown>>(sql: string, params: SqlParams = {}): Promise<T[]> {
    const { result, names } = await this.#execute(sql, params);
    await this.afterQuery(sql);
    return rowsOf(result, names) as T[];
  }

  async one<T extends Record<string, unknown>>(sql: string, params: SqlParams = {}): Promise<T | undefined> {
    const { result, names } = await this.#execute(sql, params);
    await this.afterQuery(sql);
    return rowsOf(result, names)[0] as T | undefined;
  }

  async run(sql: string, params: SqlParams = {}): Promise<{ changes: number }> {
    const { changes } = await this.#execute(sql, params);
    await this.afterWrite(sql);
    return { changes };
  }

  async exec(sql: string): Promise<void> {
    // exec() runs one statement; SQL scripts are lists of them
    await this.run(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const mine = held.getStore();
    if (mine && mine.key === this.connection) return await fn();
    const client = await this.pool.connect();
    try {
      return await held.run({ key: this.connection, client }, async () => {
        await client.query('BEGIN');
        try {
          if (this.raceId !== null) await client.query('SELECT set_config(\'derby.race_id\', $1, true)', [String(this.raceId)]);
          // One transaction at a time per race, as on SQLite (check-and-set, like Settings.getOrCreate, relies on it)
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [this.raceId === null ? this.schema : `race:${this.raceId}`]);
          const result = await fn();
          await client.query('COMMIT');
          return result;
        } catch (err) {
          try { await client.query('ROLLBACK'); } catch { /* ignore rollback errors */ }
          throw err;
        }
      });
    } catch (err) {
      // A table made or dropped in a transaction that didn't commit
      this.#identity.clear();
      throw err;
    } finally {
      client.release();
    }
  }

  async tableExists(name: string): Promise<boolean> {
    if (this.raceId !== null) return (await this.#raw('SELECT 1 FROM derby_data.race_tables WHERE name = $1', [name.toLowerCase()])).length > 0;
    return (await this.#raw(
      'SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1',
      [name.toLowerCase()],
    )).length > 0;
  }

  async location(): Promise<string> {
    return this.raceId === null ? `postgres:${this.schema}` : `race:${this.raceId}`;
  }

  async file(): Promise<string | null> {
    return null;
  }
}
