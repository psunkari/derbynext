// Setting up a race's database:
//   setup.nodata      choose the database: a new race folder (ez-new), an
//                     existing one (ez-old), or an SQLite path given directly;
//                     an empty database gets the schema.
//   database.execute  run one of the SQL scripts (schema, scenes, ...)
//   database.purge    clear results, schedules, racers, or awards
//   preferences.upload

import { heatName } from '../domain/race-events.ts';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AppContext, SessionInfo } from '../app-context.ts';
import { currentSchema } from '../db/schema.ts';
import { Settings } from '../db/settings.ts';
import { SQL_SCRIPTS } from '../db/sql-scripts.ts';
import { SqliteDb, TypedDb } from '../db/typed-db.ts';
import { hosted, hostedRaceKey, raceDb } from '../db/race-db.ts';
import { currentRace } from '../http/race-context.ts';
import { hasSqlScript, RACE_INFO_KEYS_FOR_SCHEMA_SCRIPT, runSqlScript, updateSchemaStatements } from '../engine/sql-script.ts';
import { copyRaceSetup } from '../domain/copy-setup.ts';
import { groupFormationRule, recordActionPartitionStructure } from '../domain/groups.ts';
import { recordAction } from '../domain/racers.ts';
import { cancelRunningRound, maybeCancelRunningRound } from '../domain/racing.ts';
import { Replay } from '../domain/replay.ts';
import { settingsLocked, setupPageDetails } from '../domain/setup-details.ts';
import { replyValues } from '../http/call-adapter.ts';
import { parseForm } from '../http/wire.ts';
import type { CallHandler, CallReply, Registry } from '../calls.ts';
import { Permission } from '../session/permissions.ts';
import {
  CONFIG_FILENAME, DATABASE_FILENAME, LEGACY_DATABASE_FILENAME, defaultRoles, renameLegacyDatabase, writeDerbyNextConfig,
} from '../setup/installation.ts';
import { action, field, refuse, Refusal, ReplySink } from '../calls/define.ts';

function configDir(session: SessionInfo): string {
  return isAbsolute(session.configdir_raw) ? session.configdir_raw : resolve(session.cwd, session.configdir_raw);
}

export async function details(session: SessionInfo, connection: string | null, db: TypedDb | null): Promise<Record<string, unknown>> {
  const dir = session.default_database_directory;
  return await setupPageDetails({
    connection,
    db,
    configDir: configDir(session),
    configDirShown: session.configdir_raw,
    timezone: session.timezone,
    defaultDatabaseDirectory: typeof dir === 'string' ? dir : '',
  });
}

/**
 * Whether a race folder's name is a plain name: no folders, not hidden or
 * "..", no characters some systems can't take. ("Pack 153's Derby" is fine.)
 */
export function plainFolderName(name: string): boolean {
  return /^[^/\\:*?"<>|\x00-\x1f]{1,64}$/.test(name) && !name.startsWith('.') && !name.startsWith(' ')
    && !name.endsWith(' ') && !name.endsWith('.');
}

/** The folder relpath names under dataDir ("2026/Spring Derby"), or null if it would leave dataDir. */
export function underDataDir(dataDir: string, relpath: string): string | null {
  if (!dataDir) return null;
  const parts = relpath.split('/');
  if (parts.length > 2 || !parts.every(plainFolderName)) return null;
  const root = resolve(dataDir);
  const folder = resolve(root, ...parts);
  return folder.startsWith(root + sep) ? folder : null;
}

/** Makes a race's folder and its subfolders; with reuse, a folder that's there already is fine (and kept). */
export function makeRaceFolder(directory: string, reuse = false): { settings: [string, string][] } | { code: string; message: string } {
  if (!reuse && existsSync(directory) && statSync(directory).isDirectory()) {
    return { code: 'already_exists', message: 'Directory already exists.' };
  }
  try {
    mkdirSync(directory, { recursive: true, mode: 0o755 });
  } catch (e) {
    return { code: 'mkdir', message: `${directory}:  mkdir(): ${systemMessage(e)}` };
  }
  const folders: [string, string][] = [
    ['racers', 'photo-directory'], ['cars', 'car-photo-directory'], ['videos', 'video-directory'],
    ['logs', 'logs-directory'], ['imagery', ''],
  ];
  const settings: [string, string][] = [];
  for (const [name, setting] of folders) {
    try {
      mkdirSync(join(directory, name), { mode: 0o755, recursive: reuse });
    } catch {
      return { code: `mkdir-${name}`, message: `Unable to create ${name} subdirectory.` };
    }
    if (setting) settings.push([setting, join(directory, name)]);
  }
  return { settings };
}

export function standardConfig(path: string): { database: string; homedir: string } | null {
  const readable = (p: string, dir: boolean) => {
    try {
      const st = statSync(p);
      accessSync(p, constants.R_OK);
      return dir ? st.isDirectory() : true;
    } catch {
      return false;
    }
  };
  if (!readable(path, true)) return null;
  const database = [join(path, DATABASE_FILENAME), join(path, LEGACY_DATABASE_FILENAME), join(path, basename(path) + '.sqlite3')].find((p) => readable(p, false));
  if (!database) return null;
  const has = (names: string[]) => names.some((n) => readable(join(path, n), true));
  if (!has(['Racers', 'racers']) || !has(['Cars', 'cars'])) return null;
  return { database, homedir: path };
}

function systemMessage(e: unknown): string {
  const messages: Record<string, string> = {
    EACCES: 'Permission denied', EEXIST: 'File exists', ENOENT: 'No such file or directory',
    ENOTDIR: 'Not a directory', EROFS: 'Read-only file system', EPERM: 'Operation not permitted',
  };
  const code = (e as NodeJS.ErrnoException).code ?? '';
  return messages[code] ?? (e as Error).message;
}

export interface StandardConfig { relpath: string; database: string; homedir: string }

export function listStandardConfigs(base: string, cwd: string): StandardConfig[] {
  const root = base === '' ? cwd : base;
  const results: StandardConfig[] = [];
  const visit = (relpath: string, depth: number) => {
    const config = standardConfig(root + sep + relpath);
    if (config) {
      results.push({ relpath, ...config });
      return;
    }
    if (depth > 8) return;
    let entries: string[];
    try {
      entries = readdirSync(root + sep + relpath);
    } catch {
      return;
    }
    for (const e of entries) visit(relpath + sep + e, depth + 1);
  };
  let top: string[];
  try {
    top = readdirSync(root);
  } catch {
    return [];
  }
  for (const e of top) visit(e, 1);
  const strcmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return results.sort((l, r) => {
    const lp = l.relpath.split(sep);
    const rp = r.relpath.split(sep);
    const n = lp.length;
    if (n >= 2 && n === rp.length) {
      return lp[n - 2] === rp[n - 2] ? strcmp(lp[n - 1]!, rp[n - 1]!) : -strcmp(lp[n - 2]!, rp[n - 2]!);
    }
    return strcmp(l.relpath, r.relpath);
  });
}

type Trial = { db: DatabaseSync } | { error: string; message: string };

function connect(path: string): Trial {
  try {
    return { db: new DatabaseSync(path) };
  } catch (e) {
    const err = e as { errcode?: number; message?: string };
    return err.errcode === 14
      ? { error: 'no_such_directory', message: 'SQLSTATE[HY000] [14] unable to open database file' }
      : { error: 'cant_connect', message: err.message ?? String(e) };
  }
}

type Count = { count: number } | { error: 'empty' | 'not_a_database' | 'unknown'; message: string };

function countRacers(db: DatabaseSync): Count {
  try {
    return { count: Number((db.prepare('SELECT COUNT(*) AS n FROM RegistrationInfo').get() as { n: number }).n) };
  } catch (e) {
    const err = e as { errcode?: number; message?: string };
    const message = `SQLSTATE[HY000]: General error: ${err.errcode} ${err.message}`;
    if (err.errcode === 1) return { error: 'empty', message };
    if (err.errcode === 26) return { error: 'not_a_database', message };
    return { error: 'unknown', message };
  }
}

function reply(out: ReplySink, setCookies: string[]): CallReply {
  try {
    return { ok: true, values: replyValues(out.reply()), setCookies };
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    return { ok: false, code: err.code, message: err.message, values: replyValues(err.extra), setCookies };
  }
}

function setupNodata(app: AppContext): CallHandler {
  return async ({ req, body: raw }): Promise<CallReply | null> => {
    const type = (req.headers['content-type'] ?? '').toLowerCase();
    if (type !== '' && !type.startsWith('application/x-www-form-urlencoded')) return null;
    const post = parseForm(raw.toString('utf8'));
    const ezNew = post.get('ez-new') ?? '';
    const ezOld = post.get('ez-old') ?? '';
    const given = post.get('connection_string');
    if (ezNew === '' && ezOld === '' && !(given ?? '').startsWith('sqlite:')) return null;

    const { info: session, setCookies: issued } = await app.session(req);
    let setCookies = issued;
    const out = new ReplySink();

    const configs = configDir(session);
    if (settingsLocked(configs)) {
      out.failure('locked', 'Settings are locked and cannot be changed.');
      return reply(out, setCookies);
    }
    if ((session.permissions & Permission.SetUp) === 0) {
      out.failure('notauthorized', 'Not authorized -- please see race coordinator.');
      return reply(out, setCookies);
    }

    const hostedRace = hosted() ? currentRace() : undefined;
    if (hostedRace) {
      out.failure('hosted', 'A hosted race is set up where it was made; it can\'t open or create another race.');
      return reply(out, setCookies);
    }

    const dataDir = typeof session.default_database_directory === 'string' ? session.default_database_directory : '';
    let connection: string;
    let homedir: string | false;
    const subdirs: [string, string][] = [];
    let newDatabase = '';
    if (ezNew !== '') {
      const year = new Intl.DateTimeFormat('en-US', { timeZone: session.timezone, year: 'numeric' }).format(new Date());
      const directory = plainFolderName(ezNew) ? underDataDir(dataDir, `${year}/${ezNew}`) : null;
      if (!directory) {
        out.failure('bad-name', 'A race name can\'t contain / \\ : * ? " < > | or start with a dot.');
        return reply(out, setCookies);
      }
      const made = makeRaceFolder(directory);
      if ('code' in made) {
        out.failure(made.code, made.message);
        return reply(out, setCookies);
      }
      subdirs.push(...made.settings);
      newDatabase = join(directory, DATABASE_FILENAME);
      connection = 'sqlite:' + newDatabase;
      homedir = directory;
    } else if (ezOld !== '') {
      const folder = underDataDir(dataDir, ezOld);
      const config = folder ? standardConfig(folder) : null;
      if (!config) {
        out.failure('not-recognized', `${ezOld} is not a recognized configuration.`);
        return reply(out, setCookies);
      }
      connection = renameLegacyDatabase('sqlite:' + config.database, session.cwd);
      homedir = config.homedir;
    } else {
      connection = given!;
      homedir = false;
    }

    const path = connection.slice('sqlite:'.length);
    const trial = connect(isAbsolute(path) ? path : resolve(session.cwd, path));
    if ('error' in trial) {
      out.failure(trial.error, trial.message);
      return reply(out, setCookies);
    }
    if (newDatabase) {
      try { chmodSync(newDatabase, 0o644); } catch { /* not ours to change */ }
    }
    const count = countRacers(trial.db);
    if ('error' in count) {
      if (count.error !== 'empty') {
        if (count.error === 'not_a_database') out.failure('not-a-database', `${path}\nis not a database.`);
        else out.failure('sql', count.message);
        trial.db.close();
        return reply(out, setCookies);
      }
      const { ok, executed } = await runSqlScript(new SqliteDb(trial.db), 'schema', out);
      out.set('executed', executed);
      if (!ok) {
        trial.db.close();
        return reply(out, setCookies);
      }
    }
    trial.db.close();

    try {
      const env = await app.environment();
      writeDerbyNextConfig(configs, {
        version: 1,
        connection,
        homedir,
        roles: env.roles.length ? env.roles : defaultRoles(),
        post_setup_role: env.post_setup_role ?? 'RaceCoordinator',
      });
    } catch (e) {
      out.failure('cant_write_config', `Can't write config file ${join(session.configdir_raw, CONFIG_FILENAME)}: ${(e as Error).message}`);
      return reply(out, setCookies);
    }

    const db = await raceDb(isAbsolute(path) ? path : resolve(session.cwd, path));
    const settings = await Settings.load(db);
    for (const [setting, dir] of subdirs) await settings.set(setting, dir);
    if (ezNew !== '') {
      await settings.set('derbynext-event', ezNew.trim());
      const copyFrom = (post.get('copy_from') ?? '').trim();
      if (copyFrom !== '') {
        const srcFolder = underDataDir(dataDir, copyFrom);
        const srcConfig = srcFolder ? standardConfig(srcFolder) : null;
        if (srcConfig) {
          const srcPath = renameLegacyDatabase('sqlite:' + srcConfig.database, session.cwd).slice('sqlite:'.length);
          const srcDb = await raceDb(isAbsolute(srcPath) ? srcPath : resolve(session.cwd, srcPath));
          await copyRaceSetup(db, srcDb);
        }
      }
    }
    out.success();
    out.set('details', await details(session, connection, db));

    const cookie = req.headers.cookie;
    const updated = await app.updateSession(req, cookie, { postSetupLogin: true });
    if (updated.setCookies.length) setCookies = [...setCookies, ...updated.setCookies];
    return reply(out, setCookies);
  };
}

async function schemaVersion(db: TypedDb): Promise<number | null> {
  try {
    return (await Settings.load(db)).integer('schema', 1);
  } catch {
    return null;
  }
}

async function savedRaceinfo(db: TypedDb): Promise<Map<string, string> | null> {
  try {
    const saved = new Map<string, string>();
    for (const row of await db.all<{ itemkey: string; itemvalue: string | null }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid')) {
      if (RACE_INFO_KEYS_FOR_SCHEMA_SCRIPT.includes(row.itemkey)) saved.set(row.itemkey, row.itemvalue ?? '');
    }
    return saved;
  } catch {
    return null;
  }
}

function removeFakeImages(dir: string): void {
  if (!dir) return;
  let entries: import('node:fs').Dirent<string>[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) removeFakeImages(path);
    else if (/^fake_[0-9]*\.svg$/.test(entry.name)) rmSync(path, { force: true });
  }
}

/** Clears results, schedules, racers or awards (for one round, with roundid, where that applies). */
export const databasePurge = action({
  name: 'database.purge',
  permission: Permission.SetUp,
  input: { purge: field.oneOf(['results', 'schedules', 'racers', 'awards']), roundid: field.optInt() },
  async run({ db, settings, session, log }, { purge, roundid }) {
    log({ results: 'Cleared race results', schedules: 'Removed racing schedules', racers: 'Removed every racer', awards: 'Removed every award' }[purge]
      + (roundid !== undefined && (purge === 'results' || purge === 'schedules') ? ` for ${await heatName(db, roundid, null)}` : ''));
    const sink = new ReplySink();
    const racing = { db, settings, replay: await Replay.load(db, session.homedir), json: sink };
    switch (purge) {
      case 'results': {
        const sql = 'UPDATE RaceChart SET finishtime = NULL, finishplace = NULL, completed = NULL';
        if (roundid !== undefined) {
          await db.run(sql + ' WHERE roundid = :roundid', { roundid });
          await maybeCancelRunningRound(racing, roundid);
        } else {
          await db.run(sql);
          await cancelRunningRound(racing);
        }
        break;
      }
      case 'schedules':
        if (roundid !== undefined) {
          await db.run('DELETE FROM RaceChart WHERE roundid = :roundid', { roundid });
          await maybeCancelRunningRound(racing, roundid);
        } else {
          await db.run('DELETE FROM RaceChart');
          await cancelRunningRound(racing);
        }
        break;
      case 'racers':
        await db.run('UPDATE Awards SET racerid = 0');
        await db.run('DELETE FROM RaceChart');
        await db.run('DELETE FROM Roster');
        await db.run('DELETE FROM RegistrationInfo');
        await recordAction(db, { action: 'racers.*purge' });
        removeFakeImages(settings.string('photo-directory', ''));
        removeFakeImages(settings.string('car-photo-directory', ''));
        if (settings.boolean('fake-racers')) {
          await db.run('DELETE FROM ConstituentClasses');
          await db.run('DELETE FROM Ranks');
          await db.run('DELETE FROM Classes');
          await db.run('DELETE FROM Partitions');
          await recordActionPartitionStructure(db, groupFormationRule(settings) === 'one-group');
        }
        await settings.remove('fake-racers');
        await settings.remove('full-field-calc');
        await cancelRunningRound(racing);
        break;
      case 'awards':
        await db.run('DELETE FROM Awards');
        await recordAction(db, { action: 'awards.*purge' });
        break;
    }
    return { ...sink.reply(), details: await details(session, session.connection, db) };
  },
});

/** Runs one of DerbyNext's own SQL scripts (by name): making the tables, or bringing an older race file up to date. */
export const databaseExecute = action({
  name: 'database.execute',
  permission: Permission.SetUp,
  input: { script: field.text() },
  async run({ db, settings, session, log }, { script }) {
    if (script === 'update-schema') log('Brought the race file up to date');
    if (script === 'update-schema') {
      const schema = await schemaVersion(db);
      if (schema === null || updateSchemaStatements(schema) === null) refuse('not-ready', 'This race file can\'t be updated here.');
    } else if (!hasSqlScript(script)) {
      refuse('no-such-script', `There is no script called ${script}.`);
    }
    const saved = script === 'schema' ? await savedRaceinfo(db) : null;
    const statements = script === 'update-schema' ? updateSchemaStatements((await schemaVersion(db))!) ?? undefined : undefined;
    const sink = new ReplySink();
    const { executed } = await runSqlScript(db, script, sink, statements ?? SQL_SCRIPTS[script]);
    if (saved) for (const [key, value] of saved) await settings.set(key, value);
    const reply = { executed, details: await details(session, session.connection, db) };
    try { sink.reply(); } catch (err) { refuse((err as { code: string }).code, (err as Error).message, reply); }
    return reply;
  },
});

/** Hosted: extends the race's 30-day data retention window once by 30 days (Owners only). */
export const retentionExtend = action({
  name: 'retention.extend',
  permission: Permission.SetUp,
  input: {},
  async run({ session, log }) {
    const race = currentRace();
    if (!race) refuse('not-hosted', 'Only hosted races have automatic data cleanup.');
    if (session.account?.race_role !== 'owner') refuse('notauthorized', 'Only a race Owner can extend data retention.');
    const { extendRaceRetention } = await import('../db/race-db.ts');
    if (!await extendRaceRetention(race.id!)) {
      refuse('cannot-extend', 'Retention cannot be extended (no race date, already extended once, or already cleaned up).');
    }
    log('Extended data retention by 30 days');
  },
});

/** Hosted: immediately purges personal media (photos, videos) and family sign-up links without waiting 30 days (Owners only). */
export const retentionCleanup = action({
  name: 'retention.cleanup',
  permission: Permission.SetUp,
  input: {},
  async run({ session, log }) {
    const race = currentRace();
    if (!race) refuse('not-hosted', 'Only hosted races have hosted media cleanup.');
    if (session.account?.race_role !== 'owner') refuse('notauthorized', 'Only a race Owner can delete hosted personal data.');
    const { raceRetentionInfo } = await import('../db/race-db.ts');
    const info = await raceRetentionInfo(race.id!);
    if (info?.cleanedAt) refuse('already-cleaned', 'Personal media and family sign-up links have already been deleted.');
    const { cleanupRacePersonalData } = await import('../accounts/retention.ts');
    const { mediaStore } = await import('../media/object-store.ts');
    await cleanupRacePersonalData(race.id!, race.slug, mediaStore(dirname(dirname(race.folder ?? '.'))));
    log('Deleted hosted photos, videos, and family sign-up links');
  },
});

export const setupCalls = [databasePurge, databaseExecute, retentionExtend, retentionCleanup] as const;

/** setup.nodata: opens or makes a race without needing one open first, so it keeps its own handler. */
export function registerSetup(registry: Registry, app: AppContext): void {
  registry.register('action', 'setup.nodata', setupNodata(app));
}
