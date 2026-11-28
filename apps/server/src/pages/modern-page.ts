// A DerbyNext page: the shell, a heading, and a root element the browser
// bundle fills in. Most pages are drawn by their script from the race API.

import { currentRace, racePath } from '../http/race-context.ts';
import type { AppContext } from '../app-context.ts';
import { html } from '../http/html.ts';
import type { Html } from '../http/html.ts';
import { hasPermission, loadSession, openSessionDatabase } from '../http/middleware.ts';
import { sendHtml, sendJson, toJson } from '../http/router.ts';
import type { TypedDb } from '../db/typed-db.ts';
import type { Settings } from '../db/settings.ts';
import { replaceCookie } from '../app-context.ts';
import type { SessionInfo } from '../app-context.ts';
import { SESSION_COOKIE } from '../session/node-sessions.ts';
import type { Router } from '../http/router.ts';
import { renderShell } from '../ui/shell.ts';
import { buildPageContext } from './modern.ts';
import type { PageContext } from './pages.ts';

export interface ModernPageSpec {
  path: string;
  /** Browser tab title, and the heading unless `heading` is given. */
  title: string;
  /** The heading, if not the title; a bare page shows one only if given. */
  heading?: string;
  /** The navigation entry to highlight. */
  nav?: string;
  /** Over the heading, e.g. "Before Race". */
  phase?: string;
  intro?: string;
  /** Needed to see the page; anyone may if left out. */
  permission?: number;
  /** Who should sign in, in "Sign in as ... to ...". */
  signInAs?: string;
  /** The element the page's script looks for. */
  root: string;
  /** Values for the script, as the root's data-props JSON. */
  props?: (ctx: PageContext) => Promise<unknown> | unknown;
  /** Extra markup rendered above the root container. */
  beforeRoot?: (ctx: PageContext) => Html;
  /** Extra markup inside the root. */
  body?: (ctx: PageContext) => Html;
  /** Buttons beside the heading. */
  actions?: (ctx: PageContext) => Html;
  /** A full-screen page with no navigation (kiosks, cameras, ballots). */
  bare?: boolean;
  dark?: boolean;
  /** Scripts to run before the page's own (e.g. the timer engine). */
  scripts?: string[];
  /** Permissions to grant this browser before checking, e.g. for a valid token in the URL. */
  grant?: (url: URL, settings: Settings) => number | Promise<number>;
}

export function permitted(ctx: PageContext, permission: number | undefined): boolean {
  if (permission === undefined) return true;
  // Granted bits (a mobile check-in token) sit in the session's own permissions
  // even when no one has signed in
  const perms = ctx.session.permissions | (ctx.session.role === '' ? ctx.session.anonymousPermissions : 0);
  return (perms & permission) !== 0;
}

export function signInCard(ctx: PageContext, who: string): Html {
  return html`<div class="dn-card" style="max-width:460px;margin:24px auto;">
    <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
    <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as ${who}.</p>
    <a href="login?next=${encodeURIComponent(racePath(ctx.url.pathname + ctx.url.search))}" class="dn-btn dn-btn-primary">Sign In</a>
    ${currentRace() ? html`<p style="margin:16px 0 0;font-size:13px;color:var(--dn-muted);">A shared screen, timer laptop or photo station? <a href="pair">Pair this device</a>.</p>` : ''}
  </div>`;
}

export function registerModernPage(router: Router, app: AppContext, spec: ModernPageSpec): void {
  router.get(spec.path, async ({ req, res, url }) => {
    const granted: string[] = [];
    if (spec.grant) {
      const { session } = await loadSession(app, req);
      const dbCtx = await openSessionDatabase(session);
      const bits = dbCtx ? await spec.grant(url, dbCtx.settings) : 0;
      if (bits) {
        const updated = await app.updateSession(req, req.headers.cookie, { orPermissions: bits });
        granted.push(...updated.setCookies);
        if (updated.info.session_id) req.headers.cookie = replaceCookie(req.headers.cookie, SESSION_COOKIE, updated.info.session_id);
      }
    }
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const setCookies = [...granted, ...built.setCookies];
    const shell = { title: spec.title, activeNav: spec.nav, kioskOnly: spec.bare, dark: spec.dark };
    const send = (status: number, page: Html) => {
      if (setCookies.length) res.setHeader('set-cookie', setCookies);
      sendHtml(res, status, String(page));
    };
    if (!permitted(ctx, spec.permission)) {
      const card = signInCard(ctx, spec.signInAs ?? 'the Race Coordinator to use this page');
      send(403, renderShell(ctx, { ...shell, kioskOnly: false }, card));
      return;
    }
    const props = spec.props ? toJson(await spec.props(ctx)) : undefined;
    const head = spec.bare
      ? (spec.heading ? html`<header class="dn-bare-head"><h1>${spec.heading}</h1></header>` : html``)
      : html`<div class="dn-page-head">
      <div>
        ${spec.phase ? html`<div class="phase">${spec.phase}</div>` : ''}
        <h1>${spec.heading ?? spec.title}</h1>
        ${spec.intro ? html`<p>${spec.intro}</p>` : ''}
      </div>
      ${spec.actions ? html`<div class="dn-toolbar">${spec.actions(ctx)}</div>` : ''}
    </div>`;
    const body = html`${(spec.scripts ?? []).map((src) => html`<script src="${src}"></script>
`)}<div class="${spec.bare ? 'dn-bare' : 'dn-stack'}">
      ${head}
      ${spec.beforeRoot ? spec.beforeRoot(ctx) : ''}
      <div id="${spec.root}" class="dn-stack"${props !== undefined ? html` data-props="${props}"` : ''}>${spec.body ? spec.body(ctx) : ''}</div>
    </div>`;
    send(200, renderShell(ctx, shell, body));
  });
}

export interface ApiContext {
  db: TypedDb;
  settings: Settings;
  session: SessionInfo;
  url: URL;
}

/** A read-only JSON endpoint for a page, behind a permission. */
export function registerPageApi(router: Router, app: AppContext, path: string, permission: number | undefined,
  answer: (ctx: ApiContext) => Promise<unknown> | unknown): void {
  router.get(path, async ({ req, res, url }) => {
    const { session, setCookies } = await loadSession(app, req);
    const headers: Record<string, string[]> = setCookies.length ? { 'set-cookie': setCookies } : {};
    if (permission !== undefined && !hasPermission(session, permission)) {
      sendJson(res, 403, { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator.' }, headers);
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { ok: false, code: 'not-configured', message: 'The race database is not set up.' }, headers);
      return;
    }
    sendJson(res, 200, { ok: true, ...(await answer({ ...dbCtx, session, url }) as object) }, headers);
  });
}
