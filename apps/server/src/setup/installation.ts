// Native DerbyNext installation configuration (derbynext.json), with one-time
// import support for legacy DerbyNet PHP config files (config-database.inc,
// config-roles.inc).

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { hosted } from '../db/race-db.ts';
import type { Environment, Role } from '../session/node-sessions.ts';
import { hashPassword } from '../session/password.ts';
import { Permission } from '../session/permissions.ts';
import { entry, readConfigScript } from './legacy-config.ts';
import type { ConfigScript, ConfigValue } from './legacy-config.ts';

export const CONFIG_FILENAME = 'derbynext.json';

/** The permission names legacy config-roles.inc may use (inc/permissions.inc). */
export const PERMISSION_CONSTANTS: Readonly<Record<string, number>> = {
  VIEW_RACE_RESULTS_PERMISSION: 1,
  VIEW_AWARDS_PERMISSION: 2,
  CHECK_IN_RACERS_PERMISSION: 4,
  REVERT_CHECK_IN_PERMISSION: 8,
  REGISTER_NEW_RACER_PERMISSION: 32,
  EDIT_RACER_PERMISSION: 64,
  ASSIGN_RACER_IMAGE_PERMISSION: 128,
  JUDGING_PERMISSION: 256,
  CONTROL_RACE_PERMISSION: 512,
  PRESENT_AWARDS_PERMISSION: 1024,
  EDIT_AWARDS_PERMISSION: 2048,
  TIMER_MESSAGE_PERMISSION: 4096,
  PHOTO_UPLOAD_PERMISSION: 8192,
  SET_UP_PERMISSION: 32768,
  ADMINISTRATION_PERMISSION: 65536,
};

export interface DerbyNextConfig {
  version: 1;
  connection: string | null;
  homedir: string | false | null;
  roles: Role[];
  post_setup_role: string | null;
}

export interface InstallationOptions {
  /** The website folder; relative config and photo paths are relative to it. */
  cwd: string;
  /** DERBYNEXT_CONFIG_DIR as set, or undefined for the default local config folder. */
  configDir?: string;
  /** DERBYNEXT_DATA_DIR as set, if it is. */
  dataDir?: string;
  timezone: string;
}

export function defaultRoles(): Role[] {
  return [
    { name: '', passwordHash: '', permissions: Permission.ViewRaceResults, interactive: true },
    { name: 'Timer', passwordHash: '', permissions: Permission.TimerMessage, interactive: false },
    { name: 'Photo', passwordHash: hashPassword('flashbulb'), permissions: Permission.PhotoUpload, interactive: false },
    {
      name: 'RaceCrew',
      passwordHash: hashPassword('murphy'),
      permissions:
        Permission.ViewRaceResults |
        Permission.ViewAwards |
        Permission.CheckInRacers |
        Permission.RevertCheckIn |
        Permission.AssignRacerImage |
        Permission.Judging |
        Permission.PhotoUpload |
        Permission.EditRacer |
        Permission.RegisterNewRacer,
      interactive: true,
    },
    { name: 'RaceCoordinator', passwordHash: hashPassword('doyourbest'), permissions: -1, interactive: true },
  ];
}

export function writeDerbyNextConfig(configDir: string, config: DerbyNextConfig): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, CONFIG_FILENAME), JSON.stringify(config, null, 2) + '\n');
}

function readLegacyScript(path: string, cwd: string): ConfigScript | undefined {
  let src: string;
  try {
    src = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return readConfigScript(src, PERMISSION_CONSTANTS, (args) => opens(args[0], cwd));
  } catch (err) {
    throw new Error(`Can't read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const phpString = (v: ConfigValue | undefined): string =>
  v === undefined || v === null || v === false ? '' : v === true ? '1' : typeof v === 'object' ? 'Array' : String(v);

const phpInt = (v: ConfigValue | undefined): number =>
  typeof v === 'number' ? Math.trunc(v) : typeof v === 'string' ? Number.parseInt(v, 10) || 0 : v === true ? 1 : 0;

const phpTruthy = (v: ConfigValue | undefined): boolean =>
  !(v === undefined || v === null || v === false || v === 0 || v === '' || v === '0'
    || (typeof v === 'object' && v.entries.length === 0));

/** Whether SQLite can open this connection: SQLite makes a missing file, but not a missing folder. */
function opens(connection: ConfigValue | undefined, cwd: string): boolean {
  if (typeof connection !== 'string' || !connection.startsWith('sqlite:')) return false;
  const path = connection.slice('sqlite:'.length);
  if (path === ':memory:' || path === '') return true;
  return existsSync(dirname(isAbsolute(path) ? path : resolve(cwd, path)));
}

/** One-time import of legacy DerbyNet PHP config files into DerbyNextConfig. */
export function importLegacyConfig(configAt: string, cwd: string): { config: DerbyNextConfig; configured: boolean } | undefined {
  const dbPath = join(configAt, 'config-database.inc');
  const rolesPath = join(configAt, 'config-roles.inc');
  if (!existsSync(dbPath) && !existsSync(rolesPath)) return undefined;

  const database = readLegacyScript(dbPath, cwd);
  const rolesScript = readLegacyScript(rolesPath, cwd);

  const rolesValue = rolesScript?.vars.get('roles');
  const roleEntries: [string | number, ConfigValue][] = rolesValue && typeof rolesValue === 'object'
    ? rolesValue.entries
    : [['', { entries: [['password', ''], ['permissions', -1]] }]];
  const roles: Role[] = roleEntries.map(([name, role]) => {
    const interactive = entry(role, 'interactive');
    const plainPassword = phpString(entry(role, 'password'));
    return {
      name: String(name),
      passwordHash: hashPassword(plainPassword),
      permissions: phpInt(entry(role, 'permissions')),
      interactive: interactive === undefined || interactive === null || phpTruthy(interactive),
    };
  });
  const postSetup = rolesScript?.vars.get('post_setup_role');
  const connection = database?.vars.get('db_connection_string');
  const homedir = database?.vars.get('homedir');

  return {
    configured: database?.pdo !== undefined,
    config: {
      version: 1,
      connection: connection === undefined || connection === null ? null : phpString(connection),
      homedir: homedir === undefined || homedir === null ? null : homedir === false ? false : phpString(homedir),
      roles,
      post_setup_role: postSetup === undefined || postSetup === null ? null : phpString(postSetup),
    },
  };
}

function readNativeConfig(configAt: string): DerbyNextConfig | undefined {
  const path = join(configAt, CONFIG_FILENAME);
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as Partial<DerbyNextConfig>;
  return {
    version: 1,
    connection: parsed.connection ?? null,
    homedir: parsed.homedir ?? null,
    roles: Array.isArray(parsed.roles) ? parsed.roles : [{ name: '', passwordHash: '', permissions: -1, interactive: true }],
    post_setup_role: parsed.post_setup_role ?? null,
  };
}

/** A race folder's database file. */
export const DATABASE_FILENAME = 'derbynext.sqlite';
/** What DerbyNet (and DerbyNext before) called it. */
export const LEGACY_DATABASE_FILENAME = 'derbynet.sqlite3';

/**
 * Renames a race folder's derbynet.sqlite3 (and its journal files) to
 * derbynext.sqlite, and returns the connection to use. Other file names are
 * left alone. Call it before the database is opened.
 */
export function renameLegacyDatabase(connection: string, cwd: string): string {
  if (!connection.startsWith('sqlite:')) return connection;
  const given = connection.slice('sqlite:'.length);
  if (basename(given) !== LEGACY_DATABASE_FILENAME) return connection;
  const from = isAbsolute(given) ? given : resolve(cwd, given);
  const to = join(dirname(from), DATABASE_FILENAME);
  const renamed = 'sqlite:' + join(dirname(given), DATABASE_FILENAME);
  if (existsSync(to)) return renamed;
  if (!existsSync(from)) return connection;
  renameSync(from, to);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(from + suffix)) renameSync(from + suffix, to + suffix);
  }
  return renamed;
}

/**
 * At start-up: moves the configured race's database to its new name and
 * records that in derbynext.json (which also completes a DerbyNet config
 * import). Returns the new database path when it renamed one.
 */
export function upgradeDatabaseName(options: InstallationOptions): string | undefined {
  const configRaw = options.configDir ?? 'local';
  const configAt = isAbsolute(configRaw) ? configRaw : resolve(options.cwd, configRaw);
  const config = readNativeConfig(configAt) ?? importLegacyConfig(configAt, options.cwd)?.config;
  if (!config?.connection) return undefined;
  const connection = renameLegacyDatabase(config.connection, options.cwd);
  if (connection === config.connection) return undefined;
  writeDerbyNextConfig(configAt, { ...config, connection });
  return connection.slice('sqlite:'.length);
}

export function readInstallation(options: InstallationOptions): Environment {
  const configRaw = options.configDir ?? 'local';
  const configAt = isAbsolute(configRaw) ? configRaw : resolve(options.cwd, configRaw);

  const native = readNativeConfig(configAt);
  let config: DerbyNextConfig;
  let configured: boolean;
  if (hosted()) {
    const roles = defaultRoles().map((r) => (r.name === '' ? { ...r, permissions: 0 } : r));
    config = { version: 1, connection: null, homedir: null, roles, post_setup_role: null };
    configured = false;
  } else if (native) {
    config = native;
    configured = native.connection !== null && opens(native.connection, options.cwd);
  } else {
    const imported = importLegacyConfig(configAt, options.cwd);
    if (imported) {
      config = imported.config;
      configured = imported.configured;
    } else {
      config = {
        version: 1,
        connection: null,
        homedir: null,
        roles: [{ name: '', passwordHash: '', permissions: -1, interactive: true }],
        post_setup_role: null,
      };
      configured = false;
    }
  }

  const real = (p: string): string | false => {
    try {
      return realpathSync(p);
    } catch {
      return false;
    }
  };

  return {
    roles: config.roles,
    post_setup_role: config.post_setup_role,
    configured,
    connection: config.connection,
    homedir: config.homedir,
    configdir: real(configAt) || configRaw,
    configdir_raw: configRaw,
    cwd: options.cwd,
    timezone: options.timezone,
    default_database_directory: options.dataDir !== undefined ? real(resolve(options.cwd, options.dataDir)) : '',
  };
}
