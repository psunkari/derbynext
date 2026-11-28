// Export a race as a .zip (race.sqlite + racers/ + cars/) that local DerbyNext
// opens directly, and import a local race file (.sqlite or .zip) into a race
// (copying its photos into the hosted media store).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { refuse } from '../calls/define.ts';
import { Settings } from '../db/settings.ts';
import { SQL_SCRIPTS } from '../db/sql-scripts.ts';
import { SqliteDb, type TypedDb } from '../db/typed-db.ts';
import { createZip, readZip, type ZipEntry } from '../media/zip.ts';
import type { RaceFiles } from '../media/race-files.ts';
import { FAMILIES_TABLE_SQL } from './families.ts';
import { contentType, isSvgUpload } from './photo-library.ts';
import { RACE_EVENTS_TABLE_SQL } from './race-events.ts';
import { SCHEMA } from '../routes/snapshot.ts';

const FOLDER_KEYS: [string, string][] = [
  ['photo-directory', 'racers'],
  ['car-photo-directory', 'cars'],
  ['video-directory', 'videos'],
  ['logs-directory', 'logs'],
];

const STRIPPED_RACE_INFO_KEYS = new Set(['timer-log', '_ws_trigger_port', '_websocket_url']);

const ALLOWED_COLUMNS = new Map<string, Set<string>>([
  ...SCHEMA.map(([t, cols]): [string, Set<string>] => [t, new Set(cols)]),
  ['ActionHistory', new Set(['historyid', 'received', 'request', 'response'])],
  ['DerbyNextRaceEvents', new Set(['eventid', 'at', 'who', 'heat', 'text'])],
  ['DerbyNextFamilyRacers', new Set(['racerid', 'family_id', 'family_name', 'parent_name', 'email', 'phone', 'created_at', 'updated_at'])],
]);

const KNOWN_TABLES = new Set([
  'RaceInfo', 'Classes', 'Ranks', 'Partitions', 'RegistrationInfo',
  'Rounds', 'Roster', 'RaceChart', 'Awards', 'AwardTypes', 'ActionHistory',
  'DerbyNextRaceEvents', 'DerbyNextFamilyRacers',
]);

function resolveDir(dir: string, cwd: string): string {
  if (!dir) return '';
  return isAbsolute(dir) ? dir : resolve(cwd, dir);
}

async function collectFiles(files: RaceFiles, dir: string, zipPrefix: string, out: ZipEntry[], seen: Set<string>): Promise<void> {
  if (!dir || !files.exists(dir)) return;
  const walk = async (fsDir: string, rel: string): Promise<void> => {
    for (const name of files.list(fsDir)) {
      if (!name || name === '.' || name === '..') continue;
      const fsPath = fsDir + sep + name;
      const st = files.stat(fsPath);
      if (!st) continue;
      const entryName = rel ? `${rel}/${name}` : `${zipPrefix}/${name}`;
      if (st.isDirectory) {
        await walk(fsPath, entryName);
      } else if (!seen.has(entryName)) {
        const data = await files.read(fsPath);
        if (data) {
          seen.add(entryName);
          out.push({ name: entryName, data });
        }
      }
    }
  };
  await walk(dir, '');
}

/** Exports the race database (SQLite) and its racer/car photos as a .zip archive. */
export async function exportRaceZip(
  db: TypedDb,
  settings: Settings,
  files: RaceFiles,
  cwd: string,
): Promise<{ zip: Buffer; racers: number; photos: number }> {
  if (db instanceof SqliteDb) await db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const tmp = mkdtempSync(join(tmpdir(), 'derbynext-export-'));
  const sqliteFile = join(tmp, 'race.sqlite');
  let racers = 0;
  try {
    const outDb = new DatabaseSync(sqliteFile);
    try {
      for (const stmt of SQL_SCRIPTS.schema ?? []) {
        outDb.exec(stmt);
      }
      if (await db.tableExists('DerbyNextRaceEvents')) outDb.exec(RACE_EVENTS_TABLE_SQL);
      if (await db.tableExists('DerbyNextFamilyRacers')) outDb.exec(FAMILIES_TABLE_SQL);

      const tables = outDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
      for (const { name } of tables) {
        if (!await db.tableExists(name)) continue;
        const rows = await db.all<Record<string, unknown>>(`SELECT * FROM ${name}`);
        if (name === 'RegistrationInfo') racers = rows.length;
        outDb.exec(`DELETE FROM "${name}"`);
        if (rows.length === 0) continue;

        const cols = Object.keys(rows[0]!);
        const insert = outDb.prepare(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
        for (const row of rows) {
          let vals = cols.map((c) => row[c] as string | number | null);
          if (name === 'RaceInfo') {
            const kIdx = cols.indexOf('itemkey');
            const vIdx = cols.indexOf('itemvalue');
            if (kIdx >= 0 && vIdx >= 0) {
              const folder = FOLDER_KEYS.find(([k]) => k === vals[kIdx]);
              if (folder) vals[vIdx] = folder[1];
            }
          }
          insert.run(...vals);
        }
      }
    } finally {
      outDb.close();
    }

    const entries: ZipEntry[] = [{ name: 'race.sqlite', data: readFileSync(sqliteFile) }];
    const seen = new Set<string>();
    const photoDir = resolveDir(settings.string('photo-directory', ''), cwd);
    const carDir = resolveDir(settings.get('car-photo-directory') ?? settings.string('photo-directory', ''), cwd);
    await collectFiles(files, photoDir, 'racers', entries, seen);
    if (carDir !== photoDir) {
      await collectFiles(files, carDir, 'cars', entries, seen);
    }

    return { zip: createZip(entries), racers, photos: entries.length - 1 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

function isSafePhotoEntry(name: string, data: Buffer): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0 || !PHOTO_EXTS.has(lower.slice(dot))) return false;
  return !isSvgUpload(name, contentType(name), data);
}

/** Imports a local DerbyNext race (.sqlite or .zip with race.sqlite + photos) into the current race. */
export async function importRaceArchive(
  db: TypedDb,
  files: RaceFiles,
  cwd: string,
  data: Buffer,
  filename: string,
  options: { maxRacers?: number } = {},
): Promise<{ racers: number; photos: number }> {
  const isZip = (data.length >= 4 && data.subarray(0, 4).toString('binary') === 'PK\x03\x04') || filename.toLowerCase().endsWith('.zip');
  let sqliteBytes: Buffer;
  const photoEntries: { repo: 'racers' | 'cars'; relPath: string; data: Buffer }[] = [];

  if (isZip) {
    let entries: ZipEntry[];
    try {
      entries = readZip(data);
    } catch (err) {
      refuse('bad-archive', err instanceof Error ? err.message : 'Could not read that ZIP file.');
    }
    const dbEntry = entries.find((e) => /\.(sqlite|db)$/i.test(e.name));
    if (!dbEntry) refuse('no-database', 'That ZIP file does not contain a race database (.sqlite).');
    sqliteBytes = dbEntry.data;
    for (const e of entries) {
      if (e === dbEntry || !isSafePhotoEntry(e.name, e.data)) continue;
      if (e.name.startsWith('racers/')) photoEntries.push({ repo: 'racers', relPath: e.name.slice('racers/'.length), data: e.data });
      else if (e.name.startsWith('cars/')) photoEntries.push({ repo: 'cars', relPath: e.name.slice('cars/'.length), data: e.data });
    }
  } else {
    if (data.length < 16 || data.subarray(0, 15).toString('ascii') !== 'SQLite format 3') {
      refuse('bad-database', 'Upload a DerbyNext race file (.sqlite or .zip).');
    }
    sqliteBytes = data;
  }

  // Check media cap before touching the database
  const usage = files.usage();
  if (usage) {
    const incomingBytes = photoEntries.reduce((sum, p) => sum + p.data.length, 0);
    if (usage.bytes + incomingBytes > usage.capBytes) {
      refuse('media-cap', 'Not enough media storage room for the photos in this race.');
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), 'derbynext-import-'));
  const sqliteFile = join(tmp, 'import.sqlite');
  try {
    writeFileSync(sqliteFile, sqliteBytes);
    const src = new DatabaseSync(sqliteFile, { readOnly: true });
    let racers = 0;
    try {
      const srcTables = new Set(
        (src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
          .map((t) => t.name),
      );
      if (!srcTables.has('RaceInfo') || !srcTables.has('RegistrationInfo')) {
        refuse('bad-database', 'That SQLite file is not a DerbyNext race database.');
      }
      racers = Number((src.prepare('SELECT COUNT(*) AS n FROM RegistrationInfo').get() as { n: number }).n ?? 0);
      if (options.maxRacers !== undefined && racers > options.maxRacers) {
        refuse('racer-cap', `This race allows up to ${options.maxRacers} racers, and the file has ${racers}.`);
      }

      const folderMap = new Map(FOLDER_KEYS.map(([k, sub]) => [k, join(cwd, sub)]));

      await db.transaction(async () => {
        for (const t of KNOWN_TABLES) {
          if (await db.tableExists(t)) await db.run(`DELETE FROM ${t}`);
        }
        for (const stmt of SQL_SCRIPTS.schema ?? []) {
          if (/^\s*CREATE\s+TABLE\b/i.test(stmt)) {
            await db.exec(stmt.replace(/^\s*CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i, 'CREATE TABLE IF NOT EXISTS '));
          }
        }
        if (srcTables.has('DerbyNextRaceEvents')) await db.exec(RACE_EVENTS_TABLE_SQL);
        if (srcTables.has('DerbyNextFamilyRacers')) await db.exec(FAMILIES_TABLE_SQL);

        for (const name of KNOWN_TABLES) {
          if (!srcTables.has(name)) continue;
          const allowedCols = ALLOWED_COLUMNS.get(name);
          if (!allowedCols) continue;
          const rows = src.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[];
          if (rows.length === 0) continue;
          const rawCols = Object.keys(rows[0]!);
          if (!rawCols.every((c) => allowedCols.has(c))) {
            refuse('bad-database', `Unsupported column in imported table ${name}.`);
          }
          const cols = rawCols;
          for (const row of rows) {
            if (name === 'RaceInfo' && STRIPPED_RACE_INFO_KEYS.has(String(row['itemkey'] ?? ''))) continue;
            const params: Record<string, string | number | null> = {};
            for (const c of cols) {
              let v = row[c] as string | number | null;
              if (name === 'RaceInfo' && c === 'itemvalue') {
                const key = String(row['itemkey'] ?? '');
                const mapped = folderMap.get(key);
                if (mapped) v = mapped;
              }
              params[c] = v;
            }
            await db.run(
              `INSERT INTO ${name} (${cols.join(', ')}) VALUES (${cols.map((c) => `:${c}`).join(', ')})`,
              params,
            );
          }
        }
        // Ensure folder settings exist even if the source RaceInfo omitted them
        for (const [key, value] of folderMap) {
          const existing = await db.value<number>('SELECT COUNT(*) FROM RaceInfo WHERE itemkey = :key', { key });
          if (!existing) {
            await db.run('INSERT INTO RaceInfo (itemkey, itemvalue) VALUES (:key, :value)', { key, value });
          }
        }
      });
    } finally {
      src.close();
    }

    for (const p of photoEntries) {
      const target = join(cwd, p.repo, ...p.relPath.split('/'));
      await files.write(target, p.data, contentType(p.relPath));
    }

    return { racers, photos: photoEntries.length };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
