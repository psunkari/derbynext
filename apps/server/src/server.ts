// The DerbyNext HTTP server: pages, files and the JSON APIs on the typed Router.

import { accessAtRace, hostedAccounts } from './accounts/race-access.ts';
import { hostedRaceFolder } from './app-context.ts';
import { hosted, raceForSlug } from './db/race-db.ts';
import { accountRoutes, type NewRaceSettings } from './http/account-routes.ts';
import { adminRoutes } from './http/admin-routes.ts';
import { makeRaceFolder } from './routes/setup.ts';
import { RESERVED_SLUGS, SLUG_PATTERN, withRace } from './http/race-context.ts';
import { createReadStream, statSync } from 'node:fs';
import http from 'node:http';
import { dirname } from 'node:path';
import { FolderStore, MEDIA_PATH, mediaStore } from './media/object-store.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppContext } from './app-context.ts';
import { openDatabase, summarize } from './db.ts';
import { Router, sendHtml, sendJson, sendText } from './http/router.ts';
import { isPrivatePath, serveStatic } from './http/static-files.ts';
import type { StaticFiles } from './http/static-files.ts';
import { Registry } from './calls.ts';
import { Refusal } from './calls/define.ts';
import { CHANGES_PATH } from './live/change-feed.ts';
import type { ChangeFeed } from './live/change-feed.ts';
import { registerModernPages } from './pages/modern.ts';
import { registerKioskPages } from './pages/modern-kiosk.ts';
import type { PageEnvironment, Pages } from './pages/pages.ts';
import { registerApiRoutes } from './routes/api.ts';
import { registerKioskApi } from './routes/kiosk-api.ts';
import { registerPhotosApi } from './routes/photos-api.ts';
import { registerSignup } from './routes/signup.ts';
import { registerFileAddresses } from './routes/file-addresses.ts';
import { registerActionsApi } from './routes/actions-api.ts';
import { registerMorePages } from './pages/modern-index.ts';
import { registerHostedRacePages } from './pages/hosted-race-pages.ts';

export interface ServerOptions {
  app?: AppContext;
  registry?: Registry;
  /** Path to DerbyNet's SQLite file, if known. Used for health reporting. */
  dbPath?: string;
  /** Largest request body read into memory (photo uploads go through here). */
  maxBodyBytes?: number;
  log?: (line: string) => void;
  /** Browser files (scripts, styles, images) served by Node. */
  staticFiles?: StaticFiles;
  /** Pages rendered by Node, and where their sessions and database come from. */
  pages?: { pages: Pages; env: PageEnvironment };
  /** Live updates: announces each action to browsers listening on CHANGES_PATH. */
  changes?: ChangeFeed;
}

export interface RouteStats {
  node: number;
}

export const HEALTH_PATH = '/_derbynext/health';

/** At a race not yet approved, what a device needs before it's paired (and the way to sign in). */
const TEAM_FREE = new Set(['/pair', '/pair/status', '/login']);

/**
 * The hosted version: /<slug>/... is that race's site (the rest of the
 * address is handled as the local server handles it, for that race); /<slug>
 * goes to /<slug>/. Outside a race only the files every race shares are
 * served, and the front page, so nothing reaches the installation's own race.
 * A race the site admin hasn't approved shows only to its team (people with
 * a role there) and its paired devices; others get a page saying so.
 */
async function hostedDispatch(req: IncomingMessage, res: ServerResponse, dispatch: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  staticFiles: StaticFiles | undefined, newRaceSettings?: NewRaceSettings, raceFolder?: (slug: string) => Promise<string | null>): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://derbynext.invalid');
  const m = /^\/([^/]+)(\/.*)?$/.exec(url.pathname);
  const slug = m?.[1] ?? '';
  const race = m && SLUG_PATTERN.test(slug) && !RESERVED_SLUGS.has(slug) ? await raceForSlug(slug) : null;
  if (m && race) {
    if (!m[2]) {
      res.writeHead(301, { location: `/${slug}/${url.search}` });
      res.end();
      return;
    }
    req.url = m[2] + url.search;
    const folder = raceFolder ? await raceFolder(slug) : null;
    await withRace({ slug, id: race.id, status: race.status, maxRacers: race.maxRacers, maxMediaMb: race.maxMediaMb,
      ...(folder ? { folder } : {}), ...(race.timeZone ? { timeZone: race.timeZone } : {}) }, async () => {
      if (race.status !== 'approved' && !TEAM_FREE.has(m[2]!.replace(/\/+$/, '') || '/')) {
        const access = await accessAtRace(req);
        if (!access?.role && !access?.device) {
          const signIn = access?.account ? '' : `<p><a href="/account?next=${encodeURIComponent(url.pathname)}">Sign in</a> if you help run it.</p>`;
          sendHtml(res, 403, '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
            + '<title>Not open yet</title><link rel="stylesheet" href="/css/derbynext.css"></head><body><main style="max-width:32rem;margin:2rem auto;padding:0 1rem">'
            + `<h1>This race isn't open yet</h1><p>${race.status === 'pending' ? 'It is waiting for approval. Its organizer will share the address once it opens.' : 'It is not open to the public.'}</p>${signIn}</main></body></html>\n`);
          return;
        }
      }
      await dispatch(req, res);
    });
    return;
  }
  if (url.pathname === HEALTH_PATH) {
    sendJson(res, 200, { ok: true });
    return;
  }
  // A signed link to a race's media in the folder store (Cloud Storage serves its own)
  if (url.pathname.startsWith(MEDIA_PATH) && raceFolder) {
    const store = mediaStore(dirname(dirname((await raceFolder('media')) ?? '.')));
    const key = (() => {
      try {
        return url.pathname.slice(MEDIA_PATH.length).split('/').map(decodeURIComponent).join('/');
      } catch {
        return '';
      }
    })();
    const found = store instanceof FolderStore ? store.checkLink(key, url.searchParams) : null;
    if (!found) {
      sendText(res, 403, 'This link has expired or is not valid.\n');
      return;
    }
    res.writeHead(200, { 'content-type': found.contentType || 'application/octet-stream', 'cache-control': 'private, max-age=900',
      'content-length': String(statSync(found.file).size), 'x-content-type-options': 'nosniff' });
    createReadStream(found.file).pipe(res);
    return;
  }
  if (await accountRoutes(req, res, hostedAccounts(), newRaceSettings)) return;
  if (raceFolder && await adminRoutes(req, res, hostedAccounts(), raceFolder)) return;
  if (staticFiles && !isPrivatePath(url.pathname) && serveStatic(staticFiles, req, res, url.pathname)) return;
  if (url.pathname === '/') {
    sendHtml(res, 200, '<!DOCTYPE html><html><head><title>DerbyNext</title></head><body><h1>DerbyNext</h1>'
      + '<p>Each race has its own address here: ask your race organizer for it.</p></body></html>\n');
    return;
  }
  sendHtml(res, 404, '<!DOCTYPE html><html><head><title>Not Found</title></head><body><h1>Not Found</h1>'
    + '<p>There is no race at this address.</p></body></html>\n');
}

export function createServer(options: ServerOptions): { server: http.Server; stats: RouteStats } {
  const registry = options.registry ?? new Registry();
  const maxBody = options.maxBodyBytes ?? 64 * 1024 * 1024;
  const log = options.log ?? (() => {});
  const stats: RouteStats = { node: 0 };

  const router = new Router(maxBody);

  const app = options.app;
  /** A requested race's own settings: its folders, under the installation's data folder. */
  const newRaceSettings: NewRaceSettings | undefined = app && (async (slug) => {
    const made = makeRaceFolder(hostedRaceFolder(await app.environment(), slug), true);
    return 'settings' in made ? made.settings : { message: made.message };
  });

  /** A hosted race's folder on disk, by address. */
  const raceFolder = app && (async (slug: string) => hostedRaceFolder(await app.environment(), slug));

  if (options.app) {
    registerApiRoutes(router, options.app, options.changes);
    registerKioskApi(router, options.app);
    registerPhotosApi(router, options.app, options.changes);
    registerSignup(router, options.app, options.changes);
    registerFileAddresses(router, options.app);
    registerKioskPages(router, options.app);
    registerModernPages(router, options.app);
    registerMorePages(router, options.app);
    registerHostedRacePages(router, options.app);
  }
  registerActionsApi(router, registry, options.changes, log);

  router.get(HEALTH_PATH, async ({ res }) => {
    stats.node++;
    let database: unknown = null;
    // Hosted, the installation's own race file isn't any race's database
    if (options.dbPath && !hosted()) {
      try {
        const db = await openDatabase(options.dbPath);
        try { database = summarize(db, options.dbPath); } finally { db.close(); }
      } catch (err) {
        database = { path: options.dbPath, error: (err as Error).message };
      }
    }
    sendJson(res, 200, {
      name: 'DerbyNext',
      status: 'ok',
      ported: registry.list(),
      pages: options.pages?.pages.list() ?? [],
      stats,
      database,
    });
  });

  if (options.changes) {
    const changes = options.changes;
    router.get(CHANGES_PATH, ({ req, res }) => {
      stats.node++;
      changes.subscribe(req, res);
    });
  }

  router.all((pathname) => isPrivatePath(pathname), ({ res }) => {
    stats.node++;
    sendText(res, 404, 'Not found\n', 'text/plain');
  });

  if (options.staticFiles) {
    const staticFiles = options.staticFiles;
    router.all(() => true, ({ req, res, url }) => {
      if (serveStatic(staticFiles, req, res, url.pathname)) {
        stats.node++;
        return true;
      }
      return false;
    });
  }

  if (options.pages) {
    const pages = options.pages;
    router.all(() => true, async ({ req, res, url }) => {
      if (await pages.pages.serve(pages.env, req, res, url, options.staticFiles)) {
        stats.node++;
        return true;
      }
      return false;
    });
  }

  const notFoundHandler = ({ res }: { res: ServerResponse }) => {
    stats.node++;
    sendHtml(
      res,
      404,
      '<!DOCTYPE html><html><head><title>Not Found</title></head><body><h1>Not Found</h1>'
        + '<p><a href="./">DerbyNext</a></p></body></html>\n',
    );
  };

  const gcsOrigin = (() => {
    try { return process.env.DERBYNEXT_GCS_ENDPOINT ? ' ' + new URL(process.env.DERBYNEXT_GCS_ENDPOINT).origin : ''; } catch { return ''; }
  })();
  const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
    + `img-src 'self' data: blob: https://storage.googleapis.com${gcsOrigin}; `
    + `media-src 'self' blob: https://storage.googleapis.com${gcsOrigin}; `
    + "connect-src 'self'; frame-ancestors 'self'; base-uri 'self'";

  const dispatch = (req: IncomingMessage, res: ServerResponse) => router.dispatch(req, res, notFoundHandler);
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    res.setHeader('permissions-policy', 'camera=(self), microphone=(), geolocation=()');
    res.setHeader('content-security-policy', csp);
    (hosted() ? hostedDispatch(req, res, dispatch, options.staticFiles, newRaceSettings, raceFolder) : dispatch(req, res)).catch((err) => {
      // A call saying no from deep inside (such as the race's racer cap), where the route didn't expect one
      if (err instanceof Refusal && !res.headersSent) {
        sendJson(res, err.status ?? 409, { ok: false, code: err.code, error: err.code, message: err.message });
        return;
      }
      log(`request failed: ${(err as Error).stack ?? err}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  return { server, stats };
}
