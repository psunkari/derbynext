// A race's media files (photos and their renders, replay videos, a practice
// derby's saved race), as the code that uses them sees them: paths in the
// race's folder, with the questions that code asks — does it exist, when was
// it written, what's in this folder — answered at once (synchronously).
//
// - Locally: the disk, exactly as before.
// - Hosted: the bytes are in the media store (media/object-store.ts) under
//   "races/<race id>/<path in the race's folder>", and a media index in
//   Postgres (derby_data.media: path, size, written) answers the questions.
//   The index is read once when the files are opened (per request). Paths
//   outside the race's folder are not the race's media: they don't exist and
//   can't be written. Writes count toward the race's media cap.

import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { Pool } from 'pg';
import { refuse } from '../calls/define.ts';
import { serverPool } from '../db/race-db.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import { currentRace } from '../http/race-context.ts';
import { type ObjectStore, mediaStore } from './object-store.ts';

export interface FileInfo { size: number; mtimeMs: number; isDirectory: boolean }

export interface RaceFiles {
  /** Hosted: the race's media are in the media store. */
  readonly hosted: boolean;
  exists(path: string): boolean;
  stat(path: string): FileInfo | null;
  /** The names in a folder (files and folders), sorted; [] if it isn't one. */
  list(dir: string): string[];
  read(path: string): Promise<Buffer | null>;
  /** Writes a file (making its folders); hosted, refuses past the race's media cap. */
  write(path: string, data: Buffer, contentType?: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Where a browser gets a file: this server sends it, or a signed link to the store. */
  link(path: string, origin: string, contentType: string): Promise<{ file: string } | { url: string } | null>;
  /** Hosted: bytes used and the cap; locally null. */
  usage(): { bytes: number; capBytes: number } | null;
  /** Whether files can be kept in a folder: "ok", "readonly", or "trouble" (no such folder, or not the race's). */
  folderStatus(dir: string): 'ok' | 'readonly' | 'trouble';
}

export class LocalFiles implements RaceFiles {
  readonly hosted = false;

  exists(path: string): boolean {
    return path !== '' && existsSync(path);
  }

  stat(path: string): FileInfo | null {
    try {
      const st = statSync(path);
      return { size: st.size, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory() };
    } catch {
      return null;
    }
  }

  list(dir: string): string[] {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  }

  async read(path: string): Promise<Buffer | null> {
    try {
      return readFileSync(path);
    } catch {
      return null;
    }
  }

  async write(path: string, data: Buffer): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }

  async remove(path: string): Promise<void> {
    rmSync(path, { force: true });
  }

  async link(path: string): Promise<{ file: string } | null> {
    return this.exists(path) ? { file: path } : null;
  }

  usage(): null {
    return null;
  }

  folderStatus(dir: string): 'ok' | 'readonly' | 'trouble' {
    try {
      if (!statSync(dir).isDirectory()) return 'trouble';
    } catch {
      return 'trouble';
    }
    try {
      accessSync(dir, constants.W_OK);
      return 'ok';
    } catch {
      return 'readonly';
    }
  }
}

interface Entry { size: number; mtimeMs: number }

export class HostedFiles implements RaceFiles {
  readonly hosted = true;
  readonly #raceId: number;
  readonly #root: string;
  readonly #index: Map<string, Entry>;
  readonly #store: ObjectStore;
  readonly #capBytes: number;
  readonly #pool: () => Promise<Pool>;

  constructor(raceId: number, root: string, index: Map<string, Entry>, store: ObjectStore, capBytes: number,
    pool: () => Promise<Pool> = serverPool) {
    this.#raceId = raceId;
    this.#root = resolve(root);
    this.#index = index;
    this.#store = store;
    this.#capBytes = capBytes;
    this.#pool = pool;
  }

  /** The path within the race's folder ("photos/cropped/x.jpg"), or null if it's outside it. */
  #rel(path: string): string | null {
    if (path === '') return null;
    const abs = isAbsolute(path) ? resolve(path) : resolve(this.#root, path);
    if (abs === this.#root) return '';
    const rel = relative(this.#root, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
    return rel.split(sep).join('/');
  }

  #key(rel: string): string {
    return `races/${this.#raceId}/${rel}`;
  }

  #isDir(rel: string): boolean {
    if (rel === '') return true;
    for (const k of this.#index.keys()) if (k.startsWith(`${rel}/`)) return true;
    return false;
  }

  exists(path: string): boolean {
    const rel = this.#rel(path);
    return rel !== null && (this.#index.has(rel) || this.#isDir(rel));
  }

  stat(path: string): FileInfo | null {
    const rel = this.#rel(path);
    if (rel === null) return null;
    const e = this.#index.get(rel);
    if (e) return { ...e, isDirectory: false };
    return this.#isDir(rel) ? { size: 0, mtimeMs: 0, isDirectory: true } : null;
  }

  list(dir: string): string[] {
    const rel = this.#rel(dir);
    if (rel === null) return [];
    const prefix = rel === '' ? '' : `${rel}/`;
    const names = new Set<string>();
    for (const k of this.#index.keys()) if (k.startsWith(prefix)) names.add(k.slice(prefix.length).split('/')[0]!);
    return [...names].sort();
  }

  async read(path: string): Promise<Buffer | null> {
    const rel = this.#rel(path);
    if (rel === null || !this.#index.has(rel)) return null;
    return await this.#store.get(this.#key(rel));
  }

  async write(path: string, data: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const rel = this.#rel(path);
    if (rel === null || rel === '') throw new Error(`Not in the race's folder: ${path}`);
    const estUsed = this.#used() - (this.#index.get(rel)?.size ?? 0);
    if (estUsed + data.length > this.#capBytes) {
      refuse('media-cap', `This race's photos and videos are at their limit (${Math.round(this.#capBytes / 1048576)} MB). `
        + 'Delete some, or ask the site\'s organizer for more room.', { usedBytes: estUsed, capBytes: this.#capBytes }, 409);
    }
    await this.#store.put(this.#key(rel), data, contentType);
    const pool = await this.#pool();
    const client = await pool.connect();
    let written: Date;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT 1 FROM ${DATA_SCHEMA}.races WHERE race_id = $1 FOR UPDATE`, [this.#raceId]);
      const dbUsed = Number((await client.query<{ bytes: string }>(
        `SELECT COALESCE(SUM(size), 0) AS bytes FROM ${DATA_SCHEMA}.media WHERE race_id = $1 AND path <> $2`,
        [this.#raceId, rel],
      )).rows[0]?.bytes ?? 0);
      if (dbUsed + data.length > this.#capBytes) {
        await client.query('ROLLBACK');
        await this.#store.delete(this.#key(rel)).catch(() => {});
        refuse('media-cap', `This race's photos and videos are at their limit (${Math.round(this.#capBytes / 1048576)} MB). `
          + 'Delete some, or ask the site\'s organizer for more room.', { usedBytes: dbUsed, capBytes: this.#capBytes }, 409);
      }
      const row = (await client.query<{ written: Date }>(
        `INSERT INTO ${DATA_SCHEMA}.media (race_id, path, size) VALUES ($1, $2, $3)
         ON CONFLICT (race_id, path) DO UPDATE SET size = EXCLUDED.size, written = now() RETURNING written`,
        [this.#raceId, rel, data.length],
      )).rows[0]!;
      await client.query('COMMIT');
      written = row.written;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    this.#index.set(rel, { size: data.length, mtimeMs: written.getTime() });
  }

  async remove(path: string): Promise<void> {
    const rel = this.#rel(path);
    if (rel === null || !this.#index.has(rel)) return;
    await this.#store.delete(this.#key(rel));
    await (await this.#pool()).query(`DELETE FROM ${DATA_SCHEMA}.media WHERE race_id = $1 AND path = $2`, [this.#raceId, rel]);
    this.#index.delete(rel);
  }

  async link(path: string, origin: string, contentType: string): Promise<{ url: string } | null> {
    const rel = this.#rel(path);
    if (rel === null || !this.#index.has(rel)) return null;
    return { url: await this.#store.signedUrl(this.#key(rel), origin, contentType) };
  }

  #used(): number {
    let bytes = 0;
    for (const e of this.#index.values()) bytes += e.size;
    return bytes;
  }

  usage(): { bytes: number; capBytes: number } {
    return { bytes: this.#used(), capBytes: this.#capBytes };
  }

  /** Any folder in the race's folder can keep files (folders exist as their files do). */
  folderStatus(dir: string): 'ok' | 'trouble' {
    return this.#rel(dir) === null ? 'trouble' : 'ok';
  }
}

const local = new LocalFiles();

/**
 * The files of the race this request is for: hosted, its media (index read
 * now); otherwise the disk.
 */
export async function raceFiles(): Promise<RaceFiles> {
  const race = currentRace();
  if (!race?.id || !race.folder) return local;
  const pool = await serverPool();
  const rows = (await pool.query(`SELECT path, size, written FROM ${DATA_SCHEMA}.media WHERE race_id = $1`, [race.id])).rows as
    { path: string; size: string; written: Date }[];
  const index = new Map(rows.map((r) => [r.path, { size: Number(r.size), mtimeMs: r.written.getTime() }]));
  return new HostedFiles(race.id, race.folder, index, mediaStore(dirname(dirname(race.folder))), (race.maxMediaMb ?? 2048) * 1048576);
}

/** Bytes of media a hosted race keeps, by race id (for the admin pages). */
export async function mediaUsage(): Promise<Map<number, number>> {
  const rows = (await (await serverPool()).query(`SELECT race_id, SUM(size) AS bytes FROM ${DATA_SCHEMA}.media GROUP BY race_id`)).rows as
    { race_id: string; bytes: string }[];
  return new Map(rows.map((r) => [Number(r.race_id), Number(r.bytes)]));
}
