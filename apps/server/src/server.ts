// The DerbyNext HTTP server: pages, files and the JSON APIs on the typed Router.

import { accessAtRace, hostedAccounts } from './accounts/race-access.ts';
import { hostedRaceFolder } from './app-context.ts';
import { checkDbHealth, hosted, hostedRaceKey, raceDb, raceForSlug } from './db/race-db.ts';
import { accountRoutes, type NewRaceSettings } from './http/account-routes.ts';
import { adminRoutes } from './http/admin-routes.ts';
import { renderSiteShell } from './ui/site-shell.ts';
import { makeRaceFolder } from './routes/setup.ts';
import { currentRace, RESERVED_SLUGS, SLUG_PATTERN, withRace } from './http/race-context.ts';
import { createReadStream, statSync } from 'node:fs';
import http from 'node:http';
import { dirname } from 'node:path';
import { FolderStore, MEDIA_PATH, mediaStore } from './media/object-store.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppContext } from './app-context.ts';
import { dbFor, summarize } from './db.ts';
import { BodyTooLargeError, Router, sendHtml, sendJson, sendText } from './http/router.ts';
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
import { hasValidFamilyCookie, registerSignup } from './routes/signup.ts';
import { registerFileAddresses } from './routes/file-addresses.ts';
import { registerActionsApi } from './routes/actions-api.ts';
import { registerMorePages } from './pages/modern-index.ts';
import { registerHostedRacePages } from './pages/hosted-race-pages.ts';

export interface ServerOptions {
  app?: AppContext;
  registry?: Registry;
  /** Path to the race SQLite file, if known. Used for health reporting. */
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
    res.setHeader('x-robots-tag', 'noindex, nofollow');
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
          const signIn = access?.account ? '' : `<div style="margin-top:16px"><a class="dn-btn dn-btn-primary" href="/account?next=${encodeURIComponent(url.pathname)}">Sign in</a></div>`;
          sendHtml(res, 403, renderSiteShell({ title: 'Not open yet', narrow: true },
            `<div class="dn-page-head"><h1>This race isn't open yet</h1></div><div class="dn-card">`
            + `<p style="margin:0">${race.status === 'pending' ? 'It is waiting for approval. Its organizer will share the address once it opens.' : 'It is not open to the public.'}</p>`
            + `${access?.account ? '' : '<p class="dn-muted" style="margin:10px 0 0">Sign in if you help run it.</p>'}${signIn}</div>`));
          return;
        }
      }
      await dispatch(req, res);
    });
    return;
  }
  if (url.pathname === HEALTH_PATH) {
    const dbOk = await checkDbHealth();
    sendJson(res, dbOk ? 200 : 503, { ok: dbOk, db: dbOk ? 'ok' : 'unavailable' });
    return;
  }
  if (url.pathname === '/robots.txt') {
    sendText(res, 200, 'User-agent: *\nDisallow: /\nAllow: /$\n');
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
  if (url.pathname === '/account' || url.pathname.startsWith('/account/') || url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
    res.setHeader('x-robots-tag', 'noindex, nofollow');
  }
  if (await accountRoutes(req, res, hostedAccounts(), newRaceSettings)) return;
  if (raceFolder && await adminRoutes(req, res, hostedAccounts(), raceFolder)) return;
  if (staticFiles && !isPrivatePath(url.pathname) && serveStatic(staticFiles, req, res, url.pathname)) return;
  if (url.pathname === '/') {
    sendHtml(res, 200, renderSiteShell({
      title: 'DerbyNext',
      subtitle: 'Hosted Pinewood Derby',
      narrow: true,
      headerLinks: [{ label: 'Sign in', href: '/account' }],
    }, `<div class="dn-page-head"><h1>DerbyNext</h1></div>
<div class="dn-stack">
  <div class="dn-card">
    <h2>Run your Pinewood Derby online</h2>
    <p class="dn-muted" style="margin:0 0 16px">Plan groups and lanes, check in cars, run heats with your track timer, and share live standings and awards—all from the browser.</p>
    <div class="dn-row">
      <a class="dn-btn dn-btn-primary" href="/account">Sign in to run a race</a>
    </div>
  </div>
  <div class="dn-card">
    <h2>Looking for a family race?</h2>
    <p class="dn-muted" style="margin:0">Each race has its own address here: ask your race organizer for the link or QR code.</p>
  </div>
</div>`));
    return;
  }
  sendHtml(res, 404, renderSiteShell({ title: 'Not Found', narrow: true, headerLinks: [{ label: 'Your account', href: '/account' }] },
    '<div class="dn-page-head"><h1>Not Found</h1></div><div class="dn-card"><p style="margin:0">There is no race at this address.</p></div>'));
}

/** Rejects browser cross-site state-changing requests carrying cookies (defense-in-depth CSRF guard). */
export function isCrossOriginWrite(req: IncomingMessage): boolean {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  if (!req.headers.cookie) return false;
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') return true;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    if (origin === 'null') return true;
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return true;
    }
    const reqHost = (req.headers.host ?? '').toLowerCase();
    const pubHost = (() => {
      try { return process.env.DERBYNEXT_PUBLIC_URL ? new URL(process.env.DERBYNEXT_PUBLIC_URL).host.toLowerCase() : ''; } catch { return ''; }
    })();
    if (originHost !== reqHost && (!pubHost || originHost !== pubHost)) return true;
  }
  return false;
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
        const db = await dbFor(options.dbPath);
        database = summarize(db, options.dbPath);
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
    router.get(CHANGES_PATH, async ({ req, res }) => {
      let changesOnly = false;
      const race = hosted() ? currentRace() : undefined;
      if (race) {
        const access = await accessAtRace(req);
        if (!access?.role && !access?.device) {
          const db = await raceDb(hostedRaceKey(race.slug));
          if (await hasValidFamilyCookie(req, db)) {
            changesOnly = true;
          } else {
            sendJson(res, 403, { error: 'forbidden', message: 'Not authorized.' });
            return;
          }
        }
      }
      stats.node++;
      changes.subscribe(req, res, { changesOnly });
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
    + "worker-src 'self' blob:; "
    + `img-src 'self' data: blob: https://storage.googleapis.com${gcsOrigin}; `
    + `media-src 'self' blob: https://storage.googleapis.com${gcsOrigin}; `
    + "connect-src 'self'; frame-ancestors 'self'; base-uri 'self'";

  const scrubUrl = (raw: string): string => {
    try {
      const u = new URL(raw, 'http://derbynext.invalid');
      for (const k of ['tok', 'token', 'family', 'code', 'password']) {
        if (u.searchParams.has(k)) u.searchParams.set(k, '[redacted]');
      }
      return u.pathname + u.search;
    } catch {
      return raw.split('?')[0] ?? '/';
    }
  };

  const dispatch = (req: IncomingMessage, res: ServerResponse) => router.dispatch(req, res, notFoundHandler);
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const startMs = Date.now();
    const rawUrl = req.url ?? '/';
    if (hosted() && process.env.DERBYNEXT_ACCESS_LOG !== '0' && !rawUrl.startsWith(HEALTH_PATH) && !/\.(?:css|js|svg|png|ico|woff2?)(?:\?|$)/i.test(rawUrl)) {
      res.on('finish', () => {
        const durationMs = Date.now() - startMs;
        const status = res.statusCode;
        const severity = status >= 500 ? 'ERROR' : status >= 400 ? 'WARNING' : 'INFO';
        log(JSON.stringify({
          severity,
          message: `${req.method ?? 'GET'} ${scrubUrl(rawUrl)} ${status} (${durationMs}ms)`,
          httpRequest: {
            requestMethod: req.method ?? 'GET',
            requestUrl: scrubUrl(rawUrl),
            status,
            latency: `${(durationMs / 1000).toFixed(3)}s`,
          },
          durationMs,
        }));
      });
    }
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    res.setHeader('permissions-policy', 'camera=(self), microphone=(), geolocation=()');
    res.setHeader('content-security-policy', csp);
    if (isCrossOriginWrite(req)) {
      sendJson(res, 403, { ok: false, error: 'csrf', message: 'Cross-site request blocked.' });
      return;
    }
    (hosted() ? hostedDispatch(req, res, dispatch, options.staticFiles, newRaceSettings, raceFolder) : dispatch(req, res)).catch((err) => {
      if (err instanceof BodyTooLargeError && !res.headersSent) {
        sendJson(res, 413, { ok: false, error: 'too-large', message: err.message });
        return;
      }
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
