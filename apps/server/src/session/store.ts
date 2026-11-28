// Login sessions, kept by this server in SQLite as JSON so logins survive a
// restart. Each session is identified by the `derbynext_session` cookie.

import { hosted } from '../db/race-db.ts';
import { currentRace } from '../http/race-context.ts';
import { PgSessionStore } from './pg-store.ts';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/** How long a session lasts without being used. */
const IDLE_LIFETIME_MS = 7 * 24 * 3600 * 1000;
const LOCK_TIMEOUT_MS = 30_000;

export type SessionData = Record<string, unknown>;

export function newSessionId(): string {
  return randomBytes(18).toString('base64url');
}

export function isSessionId(id: string): boolean {
  return /^[a-zA-Z0-9,_-]{16,256}$/.test(id);
}

interface Lock {
  token: number;
  timer: NodeJS.Timeout;
  waiters: (() => void)[];
}

/** Where browsers' sessions are kept: a SQLite file (local), or Postgres (hosted, pg-store.ts). */
export interface Sessions {
  /** The session's data (empty if it has none yet). */
  load(id: string): Promise<SessionData>;
  /** Changes a session, one change at a time per session, and saves it. */
  update(id: string, change: (session: SessionData) => void): Promise<SessionData>;
  destroy(id: string): Promise<void>;
}

export class SessionStore implements Sessions {
  readonly #db: DatabaseSync;
  readonly #locks = new Map<string, Lock>();
  #nextToken = 1;

  /** path: an SQLite file, or ":memory:". */
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec('CREATE TABLE IF NOT EXISTS Sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL, touched INTEGER NOT NULL)');
    this.expire();
  }

  /**
   * The stored key: hosted, a session belongs to the race it was made at
   * (its cookie is sent only there, and the server keeps it there too: the
   * same cookie at another race's address is a new, empty session).
   */
  #key(id: string): string {
    const race = currentRace();
    return race ? `${race.slug}:${id}` : id;
  }

  readRaw(id: string): string {
    const row = this.#db.prepare('SELECT data FROM Sessions WHERE id = ?').get(this.#key(id)) as { data: string } | undefined;
    return row?.data ?? '';
  }

  writeRaw(id: string, data: string): void {
    this.#db.prepare('INSERT INTO Sessions(id, data, touched) VALUES(?, ?, ?)'
      + ' ON CONFLICT(id) DO UPDATE SET data = excluded.data, touched = excluded.touched').run(this.#key(id), data, Date.now());
  }

  async destroy(id: string): Promise<void> {
    this.#db.prepare('DELETE FROM Sessions WHERE id = ?').run(this.#key(id));
  }

  async load(id: string): Promise<SessionData> {
    return this.read(id);
  }

  /** Forgets sessions that haven't been used for a week. */
  expire(): void {
    this.#db.prepare('DELETE FROM Sessions WHERE touched < ?').run(Date.now() - IDLE_LIFETIME_MS);
  }

  /** Decoded JSON session data (an empty object if missing or invalid). */
  read(id: string): SessionData {
    const raw = this.readRaw(id);
    if (raw === '') return {};
    try {
      const value: unknown = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as SessionData) : {};
    } catch {
      return {};
    }
  }

  async lock(id: string): Promise<number> {
    for (;;) {
      const held = this.#locks.get(this.#key(id));
      if (!held) break;
      await new Promise<void>((resolve) => held.waiters.push(resolve));
    }
    const token = this.#nextToken++;
    const timer = setTimeout(() => this.unlock(id, token), LOCK_TIMEOUT_MS);
    timer.unref();
    this.#locks.set(this.#key(id), { token, timer, waiters: [] });
    return token;
  }

  unlock(id: string, token: number): void {
    const held = this.#locks.get(this.#key(id));
    if (!held || held.token !== token) return;
    clearTimeout(held.timer);
    this.#locks.delete(this.#key(id));
    for (const wake of held.waiters) wake();
  }

  /** Changes a session under its lock, and saves it. */
  async update(id: string, change: (session: SessionData) => void): Promise<SessionData> {
    const token = await this.lock(id);
    try {
      const session = this.read(id);
      change(session);
      this.writeRaw(id, JSON.stringify(session));
      return session;
    } finally {
      this.unlock(id, token);
    }
  }

  close(): void {
    this.#db.close();
  }
}

/** Where this server keeps sessions: the SQLite file at path, or (hosted) Postgres, which every instance shares. */
export function sessionStoreFor(path: string): Sessions {
  return hosted() ? new PgSessionStore() : new SessionStore(path);
}
