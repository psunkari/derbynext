// Native JSON sessions kept by this server (session/store.ts).
// A visitor with no role is not logged in, and gets the permissions
// configured for the "" role.

import { basePath } from '../http/race-context.ts';
import { statSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { Permission } from './permissions.ts';
import { newSessionId, isSessionId } from './store.ts';
import type { SessionData, Sessions } from './store.ts';

export interface Role {
  name: string;
  /** scrypt:... hash, or "" for no password. */
  passwordHash: string;
  permissions: number;
  /** False for roles devices use (Timer, Photo), which people don't log in as. */
  interactive: boolean;
}

export interface Environment {
  roles: Role[];
  post_setup_role: string | null;
  configured: boolean;
  connection: string | null;
  homedir: string | false | null;
  configdir: string;
  configdir_raw: string;
  cwd: string;
  timezone: string;
  default_database_directory: string | false;
}

export const SESSION_COOKIE = 'derbynext_session';

export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

/** Caches the installation environment until any config file changes. */
export class EnvironmentCache {
  readonly #fetch: () => Promise<Environment>;
  #value: Environment | undefined;
  #stamp = '';

  constructor(fetch: () => Promise<Environment>) {
    this.#fetch = fetch;
  }

  #currentStamp(configdir: string): string {
    return ['derbynext.json', 'config-database.inc', 'config-roles.inc'].map((f) => {
      try {
        const st = statSync(join(configdir, f));
        return `${st.ino}:${st.mtimeMs}:${st.size}`;
      } catch {
        return 'none';
      }
    }).join('|');
  }

  async get(): Promise<Environment> {
    if (this.#value && this.#currentStamp(this.#value.configdir) === this.#stamp) return this.#value;
    const value = await this.#fetch();
    this.#stamp = this.#currentStamp(value.configdir);
    this.#value = value;
    return value;
  }
}

/** Fills in default role and permissions for a new or unauthenticated session. */
export function authorize(session: SessionData, env: Environment): void {
  if (session.role === undefined) session.role = '';
  if (session.permissions === undefined) {
    const anonymous = env.roles.find((r) => r.name === '');
    // With no roles config, DerbyNext lets everyone do everything.
    session.permissions = anonymous ? anonymous.permissions : -1;
  }
  if (session.setting_up !== undefined) {
    session.permissions = toInt(session.permissions) | Permission.SetUp;
  }
}

export function toInt(v: unknown): number {
  if (typeof v === 'number') return Math.trunc(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') return Number.parseInt(v, 10) || 0;
  return 0;
}

export function toStr(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '';
  return null;
}

export interface OpenedNodeSession {
  id: string;
  /** Set-Cookie headers for a session that's new with this request. */
  setCookies: string[];
  session: SessionData;
}

export function isHttpsRequest(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  return Boolean(process.env.DERBYNEXT_PUBLIC_URL?.trim().toLowerCase().startsWith('https:'));
}

export function sessionCookieHeader(req: IncomingMessage, id: string): string {
  return `${SESSION_COOKIE}=${id}; Path=${basePath()}; HttpOnly; SameSite=Lax${isHttpsRequest(req) ? '; Secure' : ''}`;
}

/** The browser's session, from its cookie, or a new one. */
export async function openSession(store: Sessions, req: IncomingMessage, cookieHeader = req.headers.cookie): Promise<OpenedNodeSession> {
  const given = cookieValue(cookieHeader, SESSION_COOKIE);
  if (given && isSessionId(given)) return { id: given, setCookies: [], session: await store.load(given) };
  const id = newSessionId();
  return { id, setCookies: [sessionCookieHeader(req, id)], session: {} };
}
