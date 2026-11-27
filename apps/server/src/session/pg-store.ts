// Browsers' sessions in Postgres (hosted): every server instance sees the
// same sessions. A session belongs to the race it was made at: the key is
// "<slug>:<id>". Changes take the session's row lock, so two requests on one
// session (on any instance) change it one after the other.

import type { Pool } from 'pg';
import { serverPool } from '../db/race-db.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import { currentRace } from '../http/race-context.ts';
import type { SessionData, Sessions } from './store.ts';

/** How long a session lasts without being used. */
const IDLE_LIFETIME_MS = 7 * 24 * 3600 * 1000;

function decode(raw: string | undefined): SessionData {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as SessionData) : {};
  } catch {
    return {};
  }
}

export class PgSessionStore implements Sessions {
  #pool: Promise<Pool> | null = null;
  #lastExpired = 0;

  #db(): Promise<Pool> {
    this.#pool ??= serverPool();
    return this.#pool;
  }

  #key(id: string): string {
    return `${currentRace()?.slug ?? ''}:${id}`;
  }

  async load(id: string): Promise<SessionData> {
    const pool = await this.#db();
    await this.#expireNowAndThen(pool);
    const row = (await pool.query(`SELECT data FROM ${DATA_SCHEMA}.sessions WHERE key = $1 AND touched >= $2`,
      [this.#key(id), Date.now() - IDLE_LIFETIME_MS])).rows[0];
    return decode(row?.data as string | undefined);
  }

  async update(id: string, change: (session: SessionData) => void): Promise<SessionData> {
    const client = await (await this.#db()).connect();
    const key = this.#key(id);
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ${DATA_SCHEMA}.sessions (key, data, touched) VALUES ($1, '{}', $2) ON CONFLICT (key) DO NOTHING`, [key, Date.now()]);
      const row = (await client.query(`SELECT data, touched FROM ${DATA_SCHEMA}.sessions WHERE key = $1 FOR UPDATE`, [key])).rows[0];
      const session = Number(row.touched) < Date.now() - IDLE_LIFETIME_MS ? {} : decode(row.data as string);
      change(session);
      await client.query(`UPDATE ${DATA_SCHEMA}.sessions SET data = $2, touched = $3 WHERE key = $1`, [key, JSON.stringify(session), Date.now()]);
      await client.query('COMMIT');
      return session;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { /* the error that matters is err */ });
      throw err;
    } finally {
      client.release();
    }
  }

  async destroy(id: string): Promise<void> {
    await (await this.#db()).query(`DELETE FROM ${DATA_SCHEMA}.sessions WHERE key = $1`, [this.#key(id)]);
  }

  /** Forgets sessions unused for a week, at most once an hour. */
  async #expireNowAndThen(pool: Pool): Promise<void> {
    if (Date.now() - this.#lastExpired < 3600_000) return;
    this.#lastExpired = Date.now();
    await pool.query(`DELETE FROM ${DATA_SCHEMA}.sessions WHERE touched < $1`, [Date.now() - IDLE_LIFETIME_MS]);
  }
}
