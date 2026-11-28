// Native application context for DerbyNext: manages sessions, installation
// configuration, and database access for routes and server-rendered pages.

import type { RaceRole } from './accounts/accounts.ts';
import { accessAtRace, DEVICE_JOB, LOCAL_ROLE, rolePasswordsHosted } from './accounts/race-access.ts';
import type { Device } from './accounts/devices.ts';
import { join } from 'node:path';
import { hostedRaceKey, hosted } from './db/race-db.ts';
import { currentRace } from './http/race-context.ts';
import type { IncomingMessage } from 'node:http';
import { currentSchema } from './db/schema.ts';
import type { TypedDb } from './db/typed-db.ts';
import { raceDb } from './db/race-db.ts';
import type { OpenedSession, PageEnvironment, Session } from './pages/pages.ts';
import { authorize, EnvironmentCache, openSession, SESSION_COOKIE, sessionCookieHeader, toInt, toStr } from './session/node-sessions.ts';
import type { Environment } from './session/node-sessions.ts';
import { newSessionId, type SessionData, type Sessions } from './session/store.ts';

export interface SessionChanges {
  set?: { address?: string };
  orPermissions?: number;
  /** Leave set-up mode and log in as the config's post-setup role. */
  postSetupLogin?: boolean;
  /** Mint a fresh session ID and destroy the previous one (prevents session fixation on role login). */
  rotateSession?: boolean;
  /** Session values to set (undefined removes one). */
  write?: Record<string, unknown>;
}

export interface SessionInfo {
  /** Hosted: the signed-in account, and its role at this race (null: none, so only what anyone gets). */
  account?: { email: string; name: string; race_role: RaceRole | null; helping?: boolean };
  /** Hosted: the shared device this browser is paired as at this race. */
  device?: Device;
  role: string;
  permissions: number;
  address: string | null;
  barcode_action: string | null;
  ok_to_vote?: boolean;
  anonymous_permissions: number;
  roles: { name: string; interactive: boolean }[];
  configured: boolean;
  connection: string | null;
  homedir: string | false | null;
  configdir: string;
  configdir_raw: string;
  cwd: string;
  timezone: string;
  default_database_directory: string | false;
  session_id?: string;
}

export interface SessionResult {
  info: SessionInfo;
  setCookies: string[];
}

export function sqlitePath(connection: string | null): string | null {
  if (!connection || !connection.startsWith('sqlite:')) return null;
  return connection.slice('sqlite:'.length);
}

/** What raceDb() opens for a connection: a race file's path, or a hosted race ("race:<slug>"). */
export function raceKey(connection: string | null): string | null {
  if (connection?.startsWith('race:')) return connection;
  return sqlitePath(connection);
}

/**
 * The environment for this request: the installation's, or, for a hosted
 * race's request, that race's (its database and folder). Hosted races are
 * set up already; their folders are under the installation's data folder.
 */
function forRequest(env: Environment): Environment {
  const race = currentRace();
  if (!race || !hosted()) return env;
  return { ...env, configured: true, connection: hostedRaceKey(race.slug), homedir: hostedRaceFolder(env, race.slug), timezone: race.timeZone || env.timezone };
}

/** A hosted race's folder (photos, videos, logs), under the installation's data folder. */
export function hostedRaceFolder(env: Pick<Environment, 'default_database_directory' | 'configdir'>, slug: string): string {
  const root = typeof env.default_database_directory === 'string' ? env.default_database_directory : join(env.configdir, 'races');
  return join(root, 'hosted', slug);
}

export function replaceCookie(header: string | undefined, name: string, value: string): string {
  const others = (header ?? '').split(';').map((c) => c.trim()).filter((c) => c && !c.startsWith(name + '='));
  return [...others, `${name}=${value}`].join('; ');
}

function toPageSession(info: SessionInfo): Session {
  return {
    role: info.role,
    permissions: info.permissions,
    address: info.address,
    anonymousPermissions: info.anonymous_permissions,
    barcodeAction: info.barcode_action,
    ...(info.ok_to_vote ? { okToVote: true } : {}),
    ...(info.account ? { account: { email: info.account.email, name: info.account.name, raceRole: info.account.race_role, ...(info.account.helping ? { helping: true } : {}) } } : {}),
    ...(info.device ? { device: info.device } : {}),
  };
}

export class AppContext {
  readonly store: Sessions;
  readonly #environment: EnvironmentCache;

  constructor(store: Sessions, readEnvironment: () => Environment | Promise<Environment>) {
    this.store = store;
    this.#environment = new EnvironmentCache(async () => readEnvironment());
  }

  async environment(): Promise<Environment> {
    return forRequest(await this.#environment.get());
  }

  #info(env: Environment, session: SessionData, id: string): SessionInfo {
    const view: SessionData = { ...session };
    authorize(view, env);
    return {
      role: toStr(view.role) ?? '',
      permissions: toInt(view.permissions),
      address: toStr(view.address),
      barcode_action: toStr(view['barcode-action']),
      ...(view['ok-to-vote'] ? { ok_to_vote: true } : {}),
      anonymous_permissions: env.roles.find((r) => r.name === '')?.permissions ?? 0,
      roles: env.roles.map((r) => ({ name: r.name, interactive: r.interactive })),
      configured: env.configured,
      connection: env.connection,
      homedir: env.homedir,
      configdir: env.configdir,
      configdir_raw: env.configdir_raw,
      cwd: env.cwd,
      timezone: env.timezone,
      default_database_directory: env.default_database_directory,
      session_id: id,
    };
  }

  async session(req: IncomingMessage): Promise<SessionResult> {
    const env = await this.environment();
    const opened = await openSession(this.store, req);
    return { info: await this.#hosted(req, env, this.#info(env, opened.session, opened.id), opened.session), setCookies: opened.setCookies };
  }

  /**
   * Hosted: permissions come from the signed-in account's role at this race,
   * and from the device this browser is paired as, on top of what anyone gets
   * there and what a page granted this browser (a QR code's token). What the
   * browser's session says about a role counts only with role passwords on
   * (tests).
   */
  async #hosted(req: IncomingMessage, env: Environment, info: SessionInfo, session: SessionData): Promise<SessionInfo> {
    if (!hosted() || !currentRace()) return info;
    const access = await accessAtRace(req);
    const base = rolePasswordsHosted()
      ? { role: info.role, permissions: info.permissions }
      : { role: '', permissions: info.anonymous_permissions | toInt(session.granted) };
    const local = access?.role ? env.roles.find((r) => r.name === LOCAL_ROLE[access.role!]) : undefined;
    const job = access?.device ? DEVICE_JOB[access.device.kind] : undefined;
    return {
      ...info,
      role: local?.name || base.role || job?.role || '',
      permissions: base.permissions | (local?.permissions ?? 0) | (job?.permissions ?? 0),
      ...(access?.account ? { account: { email: access.account.email, name: access.account.name, race_role: access.role, ...(access.helping ? { helping: true } : {}) } } : {}),
      ...(access?.device ? { device: access.device } : {}),
    };
  }

  async updateSession(req: IncomingMessage, cookie: string | undefined, changes: SessionChanges): Promise<SessionResult> {
    const env = await this.environment();
    const opened = await openSession(this.store, req, cookie);
    const apply = (s: SessionData) => {
      authorize(s, env);
      if (changes.set?.address !== undefined) s.address = changes.set.address;
      if (changes.orPermissions) {
        s.permissions = toInt(s.permissions) | changes.orPermissions;
        // Kept apart too: hosted, a granted permission counts though the session's role doesn't
        s.granted = toInt(s.granted) | changes.orPermissions;
      }
      if (changes.postSetupLogin) {
        delete s.setting_up;
        const role = env.post_setup_role ?? 'RaceCoordinator';
        s.role = role;
        s.permissions = env.roles.find((r) => r.name === role)?.permissions ?? -1;
      }
      for (const [k, v] of Object.entries(changes.write ?? {})) {
        if (v === undefined) delete s[k];
        else s[k] = v;
      }
    };
    let targetId = opened.id;
    let setCookies = opened.setCookies;
    let session: SessionData;
    if (changes.rotateSession) {
      const prior = { ...opened.session };
      await this.store.destroy(opened.id);
      targetId = newSessionId();
      session = await this.store.update(targetId, (s) => {
        Object.assign(s, prior);
        apply(s);
      });
      setCookies = [sessionCookieHeader(req, targetId)];
    } else {
      session = await this.store.update(targetId, apply);
    }
    return { info: await this.#hosted(req, env, this.#info(env, session, targetId), session), setCookies };
  }

  pageEnvironment(): PageEnvironment {
    return {
      open: async (req, options) => {
        const { info, setCookies } = await this.session(req);
        const path = raceKey(info.connection);
        let db: TypedDb | null = null;
        let usable = false;
        if (info.configured && path) {
          try {
            db = await raceDb(path);
          } catch {
            db = null;
          }
          try {
            usable = db !== null && await currentSchema(db);
          } catch {
            usable = false;
          }
        }
        if (!usable && !options?.withoutDatabase) return null;
        const opened: OpenedSession = {
          session: toPageSession(info),
          db,
          cwd: info.cwd,
          site: {
            roles: info.roles,
            configDir: info.configdir,
            configDirAsGiven: info.configdir_raw,
            homedir: info.homedir as string | false | null,
            timezone: info.timezone,
            connection: info.connection,
            defaultDatabaseDirectory: typeof info.default_database_directory === 'string' ? info.default_database_directory : '',
          },
          setCookies,
          update: async (changes) => {
            const cookiePrefix = `${SESSION_COOKIE}=`;
            const issued = opened.setCookies
              .map((c) => {
                const start = c.indexOf(cookiePrefix);
                if (start < 0) return undefined;
                const rest = c.slice(start + cookiePrefix.length);
                const end = rest.indexOf(';');
                return end < 0 ? rest : rest.slice(0, end);
              })
              .find(Boolean);
            const cookie = issued ? replaceCookie(req.headers.cookie, SESSION_COOKIE, issued) : req.headers.cookie;
            const result = await this.updateSession(req, cookie, changes);
            opened.session = toPageSession(result.info);
            opened.setCookies.push(...result.setCookies);
          },
        };
        return opened;
      },
    };
  }
}
