// What pages and file routes get to know about a request (its session, the
// site, the race database), and the file routes themselves (/photo/...,
// /image/..., /render-document/...).

import type { IncomingMessage, ServerResponse } from 'node:http';
import { Settings } from '../db/settings.ts';
import { readFileSync } from 'node:fs';
import type { StaticFiles } from '../http/static-files.ts';
import { contentType } from './files.ts';
import type { FileRoute } from './files.ts';
import { websiteFiles } from '../http/static-files.ts';
import { TypedDb } from '../db/typed-db.ts';

export interface Session {
  role: string;
  permissions: number;
  /** The kiosk address this browser was given, if any. */
  address: string | null;
  /** What a visitor who isn't logged in may do. */
  anonymousPermissions: number;
  /** What scanning a barcode does on the check-in page, if chosen. */
  barcodeAction: string | null;
  /** Whether this session has entered the ballot password for voting. */
  okToVote?: boolean;
  /** Hosted: the signed-in account and its role at this race (null: none). */
  account?: { email: string; name: string; raceRole: 'owner' | 'coordinator' | 'crew' | null; helping?: boolean };
  /** Hosted: the shared device this browser is paired as. */
  device?: { id: number; kind: 'display' | 'timer' | 'photo'; name: string };
}

/** Site configuration a page may need. */
export interface SiteConfig {
  /** The roles one can log in as; "" is the not-logged-in role. Robots' roles aren't interactive. */
  roles: { name: string; interactive: boolean }[];
  /** The configuration folder (database settings, roles, settings.lock). */
  configDir: string;
  /** The same folder as configured. */
  configDirAsGiven: string;
  /** This race's own folder, if one is set (false counts as set). */
  homedir: string | false | null;
  /** The time zone dates are shown in (an IANA name). */
  timezone: string;
  /** The database's PDO connection string, e.g. "sqlite:/path/race.sqlite". */
  connection: string | null;
  /** Where new races' folders go (DERBYNEXT_DATA_DIR); "" when unset. */
  defaultDatabaseDirectory: string;
}

export interface SessionChanges {
  set?: { address?: string };
  orPermissions?: number;
}

export interface PageContext {
  req: IncomingMessage;
  url: URL;
  session: Session;
  /** Changes the visitor's session; ctx.session reflects the result. */
  updateSession(changes: SessionChanges): Promise<void>;
  db: TypedDb;
  settings: Settings;
  /** The folder relative file paths in settings (photo folders) are resolved against. */
  cwd: string;
  site: SiteConfig;
  /** The database, or null (on pages that work without one: set-up). */
  database: TypedDb | null;
}

/** Where a request's session and database come from. */
export interface PageEnvironment {
  /**
   * The visitor's session and the race database, plus cookies to set; or
   * null when the site isn't ready for Node to serve pages (no database yet).
   */
  open(req: IncomingMessage, options?: { withoutDatabase?: boolean }): Promise<OpenedSession | null>;
}

export interface OpenedSession {
  session: Session;
  /** Null only when opened withoutDatabase and there's none (yet). */
  db: TypedDb | null;
  cwd: string;
  site: SiteConfig;
  /** Set-Cookie headers to send so far; updates may add to them. */
  setCookies: string[];
  update(changes: SessionChanges): Promise<void>;
}

export class Pages {
  readonly #fileRoutes = new Map<string, FileRoute>();

  registerFiles(route: FileRoute): void {
    this.#fileRoutes.set(route.script, route);
  }

  list(): string[] {
    return [...this.#fileRoutes.keys()];
  }

  /** Serves the file at this address, or returns false to let something else answer. */
  async serve(env: PageEnvironment, req: IncomingMessage, res: ServerResponse, url: URL, assets?: StaticFiles): Promise<boolean> {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const script = /^\/(photo|image|render-document)(\/.*)$/.exec(url.pathname);
    const fileRoute = script ? this.#fileRoutes.get(script[1]) : undefined;
    if (fileRoute) return this.#serveFile(fileRoute, script![2], env, req, res, url, assets);
    return false;
  }

  async #serveFile(route: FileRoute, pathInfo: string, env: PageEnvironment, req: IncomingMessage, res: ServerResponse,
    url: URL, assets: StaticFiles | undefined): Promise<boolean> {
    const opened = await env.open(req);
    if (!opened?.db) return false;
    const db = opened.db;
    const ctx: PageContext = {
      req, url, db, settings: await Settings.load(db), cwd: opened.cwd, site: opened.site, database: db,
      get session() { return opened.session; },
      updateSession: (changes) => opened.update(changes),
    };
    const readAsset = (path: string): Buffer | undefined => {
      return (assets ?? websiteFiles()).get(path)?.body;
    };
    const result = await route.serve(ctx, pathInfo, readAsset);
    if (result === null) return false;
    const base: Record<string, string | string[]> = {
      'x-derbynext-route': 'node',
      ...(opened.setCookies.length ? { 'set-cookie': opened.setCookies } : {}),
    };
    if ('status' in result) {
      res.writeHead(result.status, { ...base, 'content-type': 'text/plain' });
      res.end(req.method === 'HEAD' ? undefined : result.text);
      return true;
    }
    if ('redirect' in result) {
      // Hosted media: a short-lived signed link; remembered privately for less time than it lasts
      res.writeHead(302, { ...base, location: result.redirect, 'cache-control': `private, max-age=${result.maxAge}` });
      res.end();
      return true;
    }
    if ('body' in result) {
      res.writeHead(200, { ...base, ...result.headers, 'content-length': String(result.body.length) });
      res.end(req.method === 'HEAD' ? undefined : result.body);
      return true;
    }
    let body: Buffer | undefined;
    let name: string;
    if ('asset' in result) {
      name = result.asset;
      body = readAsset(result.asset);
    } else {
      name = result.file;
      try { body = readFileSync(result.file); } catch { body = undefined; }
    }
    if (!body) {
      res.writeHead(404, { ...base, 'content-type': 'text/plain' });
      res.end(req.method === 'HEAD' ? undefined : "Can't read file.\n");
      return true;
    }
    res.writeHead(200, {
      ...base,
      'content-type': contentType(name),
      'content-length': String(body.length),
      'cache-control': `max-age=${result.maxAge}, public`,
      expires: new Date(Date.now() + result.maxAge * 1000).toUTCString(),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
}
