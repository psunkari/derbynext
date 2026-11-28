// Port of action.snapshot.put: restores a database snapshot (snapshot.get's
// JSON, or DerbyNet's XML-wrapped JSON) into this database, and says what it
// did, table by table.

import { contentType, isSvgUpload } from '../domain/photo-library.ts';
import { currentRace } from '../http/race-context.ts';
import { basename, resolve, sep } from 'node:path';
import type { AppContext } from '../app-context.ts';
import { raceKey } from '../app-context.ts';
import { currentSchema } from '../db/schema.ts';
import { Settings } from '../db/settings.ts';
import { TypedDb } from '../db/typed-db.ts';
import { raceDb } from '../db/race-db.ts';
import { runSqlScript } from '../engine/sql-script.ts';
import { Photos, RENDER_CROPPED, RENDER_ORIGINAL, type PhotoRepository } from '../domain/photos.ts';
import { recordAction } from '../domain/racers.ts';
import type { CallHandler, CallReply } from '../calls.ts';
import { parseMultipart } from '../http/multipart.ts';
import { Permission } from '../session/permissions.ts';
import { ReplySink } from '../calls/define.ts';
import { SCHEMA } from './snapshot.ts';

const RACE_INFO_KEYS_FOR_SNAPSHOT = ['photo-directory', 'car-photo-directory', 'video-directory', 'logs-directory',
  '_websocket_url', '_ws_trigger_port'];
const STRIPPED_RACE_INFO_KEYS = new Set(['timer-log', '_ws_trigger_port', '_websocket_url']);
const PHOTO_EXTS = /\.(?:jpe?g|png|gif|webp)$/i;

const COLUMNS = new Map(SCHEMA);

type Scalar = string | number | boolean | null;

interface TableEntry {
  table: string;
  'high-water': unknown;
  rows: Record<string, Scalar>[];
  missing: unknown[];
}

interface PhotoEntry { basename: string; displayed: string; original?: string }

function removeBookends(s: string, start: string, stop: string): string {
  const from = s.indexOf(start);
  const to = s.lastIndexOf(stop);
  return from >= 0 && to >= 0 ? s.slice(from + start.length, to) : s;
}

function bound(v: Scalar): string | null {
  if (v === null) return null;
  if (typeof v === 'boolean') return v ? '1' : '';
  return String(v);
}

function pdoMessage(e: unknown): string {
  const err = e as { errcode?: number; errstr?: string; message?: string };
  const code = err.errcode ?? 1;
  const text = (err.message ?? String(e)).replace(/^SQLITE_\w+: /, '');
  return code === 19
    ? `SQLSTATE[23000]: Integrity constraint violation: 19 ${text}`
    : `SQLSTATE[HY000]: General error: ${code} ${text}`;
}

const isId = (v: unknown): boolean => typeof v === 'number' ? Number.isInteger(v) : typeof v === 'string' && /^-?\d+$/.test(v);

/**
 * A photo's file name from a snapshot: a plain name, no folders. Letters
 * of any language, digits, spaces and ._()- (DerbyNet kept names as
 * uploaded, so "Zoë Brontë.jpg" happens).
 */
export function safePhotoName(name: unknown): name is string {
  return typeof name === 'string' && name.trim() === name && name !== '.' && name !== '..'
    && basename(name) === name && /^[\p{L}\p{N}_ .()-]{1,200}$/u.test(name) && PHOTO_EXTS.test(name);
}

const isHex = (v: unknown): boolean => typeof v === 'string' && /^(?:[0-9a-fA-F]{2})*$/.test(v);

function safePhoto(photo: unknown): boolean {
  if (photo === undefined || photo === null || photo === '') return true;
  if (typeof photo !== 'object' || Array.isArray(photo)) return false;
  const p = photo as Partial<PhotoEntry>;
  if (!safePhotoName(p.basename) || !isHex(p.displayed) || (p.original !== undefined && !isHex(p.original))) return false;
  const ct = contentType(p.basename);
  if (isSvgUpload(p.basename, ct, Buffer.from(p.displayed!, 'hex'))) return false;
  if (p.original !== undefined && isSvgUpload(p.basename, ct, Buffer.from(p.original, 'hex'))) return false;
  return true;
}

/**
 * Whether every entry is one restore can take: tables and columns it knows
 * (their names go into SQL), plain values, whole-number ids, and photos with
 * plain file names.
 */
function safe(entries: unknown[]): boolean {
  for (const e of entries) {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) return false;
    const entry = e as Partial<TableEntry> & Record<string, unknown>;
    if (!('table' in entry)) {
      if (!('racerid' in entry)) continue;
      if (!isId(entry.racerid) || !safePhoto(entry['imagefile']) || !safePhoto(entry['carphoto'])) return false;
      continue;
    }
    const columns = COLUMNS.get(String(entry.table));
    if (!columns || !Array.isArray(entry.rows) || !Array.isArray(entry.missing) || !isId(entry['high-water'])) return false;
    if (!entry.missing.every(isId)) return false;
    for (const row of entry.rows) {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
      if (!Object.keys(row).every((c) => columns.includes(c))) return false;
      if (Object.values(row).some((v) => v !== null && typeof v === 'object')) return false;
    }
  }
  return true;
}

/** The snapshot's entries, whether it came as a list or (DerbyNet's PHP arrays) an object. */
function entriesOf(json: unknown): unknown[] | null {
  if (Array.isArray(json)) return json;
  if (json !== null && typeof json === 'object') return Object.values(json);
  return null;
}

/** One pass over a table's rows (a table is tried again, up to ten times, while rows fail). */
export interface TableRestore {
  table: string;
  'rows-before': number;
  idcolumn: string;
  'rows-received': number;
  exceptions: string[];
}

export interface SnapshotRestore {
  ok: boolean;
  code?: string;
  message?: string;
  tables: TableRestore[];
  /** Failures deleting rows the snapshot doesn't have. */
  exceptions: string[];
}

async function restoreOneTable(db: TypedDb, entry: TableEntry, passes: TableRestore[]): Promise<void> {
  const table = entry.table;
  const idColumn = COLUMNS.get(table)![0]!;
  let tryAgain = true;
  for (let attempts = 0; tryAgain && attempts < 10; ++attempts) {
    tryAgain = false;
    const before = await db.value<number>(`SELECT COUNT(*) FROM ${table}`) ?? 0;
    const pass: TableRestore = { table, 'rows-before': Number(before), idcolumn: idColumn, 'rows-received': 0, exceptions: [] };
    passes.push(pass);
    let count = 0;
    for (const row of entry.rows) {
      if (table === 'RaceInfo' && STRIPPED_RACE_INFO_KEYS.has(String(row.itemkey ?? ''))) continue;
      ++count;
      const id = bound(row[idColumn] ?? null);
      const columns = Object.keys(row);
      const params: Record<string, string | null> = {};
      for (const c of columns) params[c] = bound(row[c]!);
      try {
        if (await db.one(`SELECT 1 AS found FROM ${table} WHERE ${idColumn} = :id`, { id })) {
          await db.run(`UPDATE ${table} SET ${columns.map((c) => `${c} = :${c}`).join(', ')} WHERE ${idColumn} = :id__`,
            { ...params, id__: id });
        } else {
          await db.run(`INSERT INTO ${table}(${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`, params);
        }
      } catch (e) {
        pass.exceptions.push(pdoMessage(e));
        tryAgain = true;
      }
    }
    pass['rows-received'] = count;
  }
}

async function restoreOnePhoto(db: TypedDb, racerid: Scalar, repo: PhotoRepository, photo: PhotoEntry): Promise<void> {
  // safe() checked the name; resolving it again keeps the file in its folder whatever happens
  const dir = (label: string): string => {
    const folder = resolve(repo.lookup(label)!.directory);
    if (!resolve(folder, photo.basename).startsWith(folder + sep)) throw new Error('Unsafe snapshot payload');
    return folder;
  };
  let cropped: string;
  if (photo.original !== undefined) {
    await repo.files.write(dir(RENDER_ORIGINAL) + sep + photo.basename, Buffer.from(photo.original, 'hex'), contentType(photo.basename));
    cropped = dir(RENDER_CROPPED);
  } else {
    cropped = dir(RENDER_ORIGINAL);
  }
  cropped = cropped + sep + photo.basename;
  await repo.files.write(cropped, Buffer.from(photo.displayed, 'hex'), contentType(photo.basename));
  await db.run(`UPDATE RegistrationInfo SET ${repo.columnName} = :cropped WHERE racerid = :racerid`, {
    cropped,
    racerid: bound(racerid),
  });
}

export async function restoreSnapshot(db: TypedDb, cwd: string, text: string): Promise<SnapshotRestore> {
  const result: SnapshotRestore = { ok: true, tables: [], exceptions: [] };
  let json: unknown;
  try {
    json = JSON.parse(removeBookends(removeBookends(text, '<snapshot>', '</snapshot>'), '<![CDATA[', ']]>'));
  } catch {
    json = null;
  }
  const list = entriesOf(json);
  if (!list || list.length === 0) {
    return { ...result, ok: false, code: 'json-parsing', message: 'Failed to parse JSON text.' };
  }
  if (!safe(list)) {
    return { ...result, ok: false, code: 'unsafe', message: 'The snapshot has tables, columns or file names this race does not.' };
  }
  const entries = list as Record<string, unknown>[];
  // Hosted: a snapshot can't bring in more racers than the race's cap (sum across any duplicate table entries)
  const cap = currentRace()?.maxRacers;
  const totalRacers = entries
    .filter((e) => e && (e as { table?: unknown }).table === 'RegistrationInfo')
    .reduce((sum, e) => sum + ((e as { rows?: unknown[] }).rows?.length ?? 0), 0);
  if (cap !== undefined && totalRacers > cap) {
    return { ...result, ok: false, code: 'racer-cap',
      message: `The snapshot has ${totalRacers} racers; this race can have up to ${cap}. Ask the site's organizer if you need more.` };
  }
  const saved = new Map<string, string>();
  for (const row of await db.all<{ itemkey: string; itemvalue: string }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid')) {
    if (RACE_INFO_KEYS_FOR_SNAPSHOT.includes(row.itemkey)) saved.set(row.itemkey, row.itemvalue);
  }
  await runSqlScript(db, 'schema', new ReplySink());
  for (const entry of entries) if (entry && 'table' in entry) await restoreOneTable(db, entry as unknown as TableEntry, result.tables);
  let tryAgain = false;
  for (const entry of [...entries].reverse()) {
    if (!entry || !('table' in entry)) continue;
    const e = entry as unknown as TableEntry;
    const idColumn = COLUMNS.get(e.table)![0]!;
    try {
      await db.exec(`DELETE FROM ${e.table} WHERE ${idColumn} > ${Number(e['high-water'])}`
        + (e.missing.length > 0 ? `  OR ${idColumn} IN (0,${e.missing.map(Number).join(',')})` : ''));
    } catch (err) {
      result.exceptions.push(pdoMessage(err));
      tryAgain = true;
    }
  }
  const settings = await Settings.load(db);
  for (const [k, v] of saved) await settings.set(k, v);
  const photos = await Photos.load(db, cwd);
  for (const entry of entries) {
    if (!entry || !('racerid' in entry)) continue;
    if (entry['imagefile']) await restoreOnePhoto(db, entry['racerid'] as Scalar, photos.head(), entry['imagefile'] as PhotoEntry);
    if (entry['carphoto']) await restoreOnePhoto(db, entry['racerid'] as Scalar, photos.car(), entry['carphoto'] as PhotoEntry);
  }
  if (tryAgain) return { ...result, ok: false, code: 'too_many_tries', message: 'Still unable to sync after retries' };
  return result;
}

export function snapshotPutHandler(app: AppContext): CallHandler {
  return async ({ call, req, body }): Promise<CallReply | null> => {
    const type = req.headers['content-type'] ?? '';
    if (!type.toLowerCase().startsWith('multipart/form-data')) return null;
    const { info, setCookies } = await app.session(req);
    const dbPath = raceKey(info.connection);
    if (!info.configured || !dbPath) return null;
    if ((info.permissions & Permission.SetUp) === 0) {
      return { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator', setCookies };
    }
    const form = parseMultipart(body, type);
    if (!form) return null;
    const db = await raceDb(dbPath);
    if (!await currentSchema(db)) return null;

    const upload = form.files.get('snapshot');
    const text = upload?.data.toString('utf8') ?? '';
    let json: unknown;
    try {
      json = JSON.parse(removeBookends(removeBookends(text, '<snapshot>', '</snapshot>'), '<![CDATA[', ']]>'));
    } catch {
      json = null;
    }
    const list = entriesOf(json);
    if (list && list.length > 0 && !safe(list)) {
      return { ok: false, code: 'unsupported', message: 'The snapshot has tables, columns or file names this race does not.', setCookies };
    }

    // The race log names the action from the address
    const args: Record<string, string> = {};
    if (!form.fields.has('action')) args.action = call.name;
    for (const [k, v] of form.fields) args[k] = k === 'action' ? call.name : v;
    await recordAction(db, args);

    const { ok, code, message, ...restore } = await restoreSnapshot(db, info.cwd, text);
    const values = { file: { name: upload?.filename ?? '', size: upload?.data.length ?? 0 }, ...restore };
    return ok
      ? { ok: true, values, setCookies }
      : { ok: false, code: code!, message: message!, values, setCookies };
  };
}
