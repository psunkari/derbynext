// Modernized DerbyNext pages served at clean URLs (/, /login, /kiosk/now-racing),
// built on the shared design system and ES2020 TypeScript client bundle.

import { currentRace } from '../http/race-context.ts';
import { racePath } from '../http/race-context.ts';
import { rolePasswordsHosted } from '../accounts/race-access.ts';
import { hosted } from '../db/race-db.ts';
import type { IncomingMessage } from 'node:http';
import type { AppContext } from '../app-context.ts';
import { escapeHtml, html } from '../http/html.ts';
import { loadSession, openSessionDatabase } from '../http/middleware.ts';
import { sendHtml } from '../http/router.ts';
import type { Router } from '../http/router.ts';
import { preferredUrls } from '../http/server-urls.ts';
import { printablesBody } from './modern-print.ts';
import { loadPdfkit } from '../printables/pdfkit-surface.ts';
import { Permission } from '../session/permissions.ts';
import { renderShell, visibleNavGroups } from '../ui/shell.ts';
import { renderSiteShell } from '../ui/site-shell.ts';
import { purposeToken } from '../session/mobile-checkin-token.ts';
import { version } from '../version.ts';
import { TypedDb } from '../db/typed-db.ts';
import { checklist } from '../domain/checklist.ts';
import { familyCodesOn } from '../domain/families.ts';
import { publicPhones } from '../domain/phones.ts';
import { jsonTimerState } from '../domain/timer.ts';
import { readPlan } from '../domain/plan.ts';
import type { PageContext } from './pages.ts';

export async function buildPageContext(app: AppContext, req: IncomingMessage, url: URL): Promise<{
  ctx: PageContext;
  setCookies: string[];
} | null> {
  const { session, setCookies } = await loadSession(app, req);
  const dbCtx = await openSessionDatabase(session);
  if (!dbCtx) return null;
  const ctx: PageContext = {
    req,
    url,
    db: dbCtx.db,
    settings: dbCtx.settings,
    database: dbCtx.db,
    cwd: session.cwd,
    site: {
      roles: session.roles,
      configDir: session.configdir,
      configDirAsGiven: session.configdir_raw,
      homedir: session.homedir as string | false | null,
      timezone: session.timezone,
      connection: session.connection,
      defaultDatabaseDirectory: typeof session.default_database_directory === 'string' ? session.default_database_directory : '',
    },
    session: {
      role: session.role,
      permissions: session.permissions,
      address: session.address,
      anonymousPermissions: session.anonymous_permissions,
      barcodeAction: session.barcode_action,
      ...(session.account ? { account: { email: session.account.email, name: session.account.name, raceRole: session.account.race_role, ...(session.account.helping ? { helping: true } : {}) } } : {}),
      ...(session.device ? { device: session.device } : {}),
    },
    updateSession: async () => {},
  };
  return { ctx, setCookies };
}

export function registerModernPages(router: Router, app: AppContext): void {
  router.get('/', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx, setCookies } = built;
    const groups = visibleNavGroups(ctx);
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    const organizer = (perms & Permission.SetUp) !== 0;
    const db = ctx.db;
    const event = (await readPlan(db, ctx.settings)).event;
    if (hosted() && currentRace() && perms === 0 && !ctx.session.account && !ctx.session.device) {
      const signInUrl = `/account?next=${encodeURIComponent(racePath('/'))}`;
      const familyLinks: string[] = [];
      if (publicPhones(ctx.settings) && familyCodesOn(ctx.settings)) {
        familyLinks.push(`<a class="dn-btn" href="${escapeHtml(racePath('/signup'))}">Follow your racer</a>`);
      }
      if (publicPhones(ctx.settings)) {
        familyLinks.push(`<a class="dn-btn" href="${escapeHtml(racePath('/vote'))}">Vote for awards</a>`);
      }
      const privateHtml = renderSiteShell({
        title: event,
        subtitle: event,
        narrow: true,
        headerLinks: [{ label: 'Sign in', href: signInUrl }],
      }, `<div class="dn-page-head"><h1>${escapeHtml(event)}</h1></div>
<div class="dn-stack">
  <div class="dn-card">
    <h2>Race organizers &amp; crew</h2>
    <p class="dn-muted" style="margin:0 0 16px">Sign in with your account to manage check-in, heats, awards, and results.</p>
    <div class="dn-row">
      <a class="dn-btn dn-btn-primary" href="${escapeHtml(signInUrl)}">Sign in</a>
      <a class="dn-btn" href="${escapeHtml(racePath('/pair'))}">Pair a screen or timer</a>
    </div>
  </div>
  <div class="dn-card">
    <h2>Families</h2>
    <p class="dn-muted" style="margin:0${familyLinks.length ? ' 0 16px' : ''}">To protect racers' privacy, use the private sign-up or family link shared by your race organizer.</p>
    ${familyLinks.length ? `<div class="dn-row">${familyLinks.join('')}</div>` : ''}
  </div>
</div>`);
      const headers: Record<string, string | string[]> = {
        'content-type': 'text/html; charset=UTF-8',
        'x-derbynext-route': 'node',
      };
      if (setCookies.length) headers['set-cookie'] = setCookies;
      res.writeHead(200, headers);
      res.end(privateHtml);
      return;
    }
    const steps = organizer ? await checklist(db, ctx.settings) : [];
    const readiness = organizer ? await (async () => {
      const totalRacers = Number(await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo') ?? 0);
      const checkedIn = Number(await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE passedinspection <> 0') ?? 0);
      const heatsTotal = Number(await db.value<number>('SELECT COUNT(*) FROM (SELECT DISTINCT roundid, heat FROM RaceChart) AS h') ?? 0);
      const heatsRaced = Number(await db.value<number>(
        'SELECT COUNT(*) FROM (SELECT DISTINCT roundid, heat FROM RaceChart WHERE finishtime IS NOT NULL OR finishplace IS NOT NULL) AS h',
      ) ?? 0);
      const timer = await jsonTimerState(db, ctx.settings);
      const timerSim = ctx.settings.boolean('simulated-timer');
      const timerLabel = timerSim ? 'Simulated' : timer.connected ? 'Connected' : 'Not connected';
      const timerTone = timerSim || timer.connected ? 'ok' : 'muted';
      const nowSec = Math.floor(Date.now() / 1000);
      const screens = Number(await db.value<number>('SELECT COUNT(*) FROM Kiosks WHERE last_contact >= :since', { since: nowSec - 300 }) ?? 0);
      const pct = totalRacers > 0 ? Math.round((checkedIn / totalRacers) * 100) : 0;
      return { totalRacers, checkedIn, pct, heatsTotal, heatsRaced, timerLabel, timerTone, screens };
    })() : null;
    const tools = html`<div class="dn-grid">
        ${groups.map((g) => html`<div class="dn-card">
          <div class="dn-nav-label" style="padding:0 0 8px;">${g.phase}</div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${g.items.map((item) => html`<a class="dn-launcher-item" href="${item.href}">
              <div class="dn-launcher-title">${item.label}</div>
              <div class="dn-launcher-desc">${item.desc}</div>
            </a>`)}
          </div>
        </div>`)}
      </div>`;
    const body = organizer && readiness
      ? html`
      <div class="dn-page-head"><div><div class="phase">Home</div><h1>${event}</h1>
        <p>Six steps from an empty race to awards. Do them in order; the next one is lit up.</p></div></div>
      <div class="dn-readiness" aria-label="Race-day readiness">
        <a class="dn-stat-card" href="checkin">
          <div class="dn-stat-label">Checked In</div>
          <div class="dn-stat-value">${readiness.checkedIn} <span class="dn-stat-of">/ ${readiness.totalRacers}</span></div>
          <div class="dn-stat-bar" aria-hidden="true"><span style="width:${readiness.pct}%"></span></div>
        </a>
        <a class="dn-stat-card" href="coordinator">
          <div class="dn-stat-label">Heats Raced</div>
          <div class="dn-stat-value">${readiness.heatsTotal > 0 ? html`${readiness.heatsRaced} <span class="dn-stat-of">/ ${readiness.heatsTotal}</span>` : html`<span class="dn-stat-of">Not scheduled</span>`}</div>
          <div class="dn-stat-sub">${readiness.heatsTotal > 0 ? `${readiness.heatsTotal - readiness.heatsRaced} remaining` : 'Schedule from Race Console'}</div>
        </a>
        <a class="dn-stat-card" href="timer-test">
          <div class="dn-stat-label">Track Timer</div>
          <div class="dn-stat-value dn-stat-${readiness.timerTone}">${readiness.timerLabel}</div>
          <div class="dn-stat-sub">${readiness.timerTone === 'ok' ? 'Ready to time heats' : 'Open Browser Timer or Timer Test'}</div>
        </a>
        <a class="dn-stat-card" href="kiosk-dashboard">
          <div class="dn-stat-label">Live Screens</div>
          <div class="dn-stat-value">${readiness.screens} <span class="dn-stat-of">active</span></div>
          <div class="dn-stat-sub">${readiness.screens > 0 ? 'Manage displays' : 'Pair a projector or TV'}</div>
        </a>
      </div>
      <ol class="dn-checklist">
        ${steps.map((s, i) => html`<li class="dn-step dn-step-${s.state}" data-step="${s.id}">
          <div class="dn-step-mark" aria-hidden="true">${s.state === 'done' ? '✓' : String(i + 1)}</div>
          <div class="dn-step-body">
            <div class="dn-step-title">${s.title}${s.optional ? html` <span class="dn-step-optional">optional</span>` : ''}</div>
            <div class="dn-step-status">${s.status}</div>
            ${s.more.length ? html`<div class="dn-step-more">${s.more.map((m) => html`<a href="${m.href}">${m.label}</a>`)}</div>` : ''}
          </div>
          <a class="dn-btn ${s.state === 'now' ? 'dn-btn-primary' : ''}" href="${s.next.href}">${s.next.label}</a>
        </li>`)}
      </ol>
      <details class="dn-all-tools">
        <summary>All tools</summary>
        ${tools}
      </details>`
      : html`
      <div style="margin-bottom:18px;">
        <div style="font-size:12px;color:var(--dn-muted);">Home</div>
        <h1 style="margin:4px 0 0;font-size:22px;">${event}</h1>
      </div>
      ${tools}`;
    const headers: Record<string, string | string[]> = {
      'content-type': 'text/html; charset=UTF-8',
      'x-derbynext-route': 'node',
    };
    if (setCookies.length) headers['set-cookie'] = setCookies;
    res.writeHead(200, headers);
    res.end(String(renderShell(ctx, { title: 'Home', activeNav: 'home' }, body)));
  });

  router.get('/login', async ({ req, res, url }) => {
    if (url.searchParams.get('logout') === '1') {
      const env = await app.environment();
      const anon = env.roles.find((r) => r.name === '');
      const { setCookies } = await app.updateSession(req, req.headers.cookie, {
        write: { permissions: anon ? anon.permissions : 0, setting_up: undefined, role: undefined },
      });
      res.writeHead(302, {
        location: racePath('/'),
        'x-derbynext-route': 'node',
        ...(setCookies.length ? { 'set-cookie': setCookies } : {}),
      });
      res.end();
      return;
    }

    // Hosted: people sign in with their accounts (at the top of the site), then come back here
    if (hosted() && !rolePasswordsHosted()) {
      const next = url.searchParams.get('next');
      res.writeHead(302, { location: `/account?next=${encodeURIComponent(next?.startsWith(racePath('/')) ? next : racePath('/'))}`, 'x-derbynext-route': 'node' });
      res.end();
      return;
    }

    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const roles = ctx.site.roles.filter((r) => r.interactive && r.name !== '');
    const body = html`
      <div class="dn-card" style="max-width:420px;margin:24px auto;">
        <h1 style="margin:0 0 6px;font-size:18px;">Sign In</h1>
        <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Choose a race role to unlock coordinator or check-in controls.</p>
        <form id="dn-login-form" style="display:flex;flex-direction:column;gap:12px;">
          <label style="display:flex;flex-direction:column;gap:4px;font-size:13px;">
            <span>Role</span>
            <select id="dn-login-role" class="dn-select">
              ${roles.map((r) => html`<option value="${r.name}">${r.name}</option>`)}
            </select>
          </label>
          <label style="display:flex;flex-direction:column;gap:4px;font-size:13px;">
            <span>Password</span>
            <input id="dn-login-password" type="password" class="dn-input" autocomplete="current-password" />
          </label>
          <div id="dn-login-error" class="dn-hidden" style="font-size:12px;color:var(--dn-error);"></div>
          <button type="submit" class="dn-btn dn-btn-primary">Sign In</button>
        </form>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Sign In' }, body)));
  });

  router.get('/coordinator', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.ControlRace) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as Race Coordinator to control heats and racing.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Race Console', activeNav: 'coordinator' }, denied)));
      return;
    }

    const body = html`
      <div id="dn-coordinator-root" style="display:flex;flex-direction:column;gap:16px;">
        <div class="dn-card" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
          <div>
            <div style="font-size:12px;color:var(--dn-muted);">Race Console</div>
            <h1 id="dn-coord-heat-title" style="margin:4px 0 0;font-size:20px;">Loading heat…</h1>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <button id="dn-coord-prev-btn" type="button" class="dn-btn">Prev Heat</button>
            <button id="dn-coord-next-btn" type="button" class="dn-btn">Next Heat</button>
            <button id="dn-coord-rerun-btn" type="button" class="dn-btn">Rerun Heat</button>
            <button id="dn-coord-manual-btn" type="button" class="dn-btn">Enter Results</button>
            <button id="dn-coord-racing-btn" type="button" class="dn-btn dn-btn-primary">Start Racing</button>
            <button id="dn-coord-start-btn" type="button" class="dn-btn dn-btn-go" hidden
              title="Release the start gate for this heat">Start Heat</button>
          </div>
        </div>

        ${ctx.settings.string('derbynext-timer', '') === 'none' ? await (async () => {
          const finishUrl = `${preferredUrls(req, ctx.site.configDir, url.protocol === 'https:')[0] ?? ''}/finish?tok=${await purposeToken(ctx.settings, 'finish')}`;
          return html`<div class="dn-card dn-qr-card">
            <div data-qr="${finishUrl}" data-qr-size="132" class="dn-qr-box"></div>
            <div>
              <h2 style="margin:0 0 4px;font-size:16px;">Finish line</h2>
              <p style="margin:0 0 8px;font-size:13px;color:var(--dn-muted);">This race has no timer. A helper at the finish line scans this with their phone, then taps each heat's cars in the order they finish. It works for the rest of the day.</p>
              <a href="${finishUrl}" target="_blank" style="font-size:13px;color:var(--dn-link);">Open the finish line here</a>
            </div>
          </div>`;
        })() : ''}
        <div id="dn-coord-check" class="dn-card dn-coord-wave" hidden></div>
        <div id="dn-coord-wave" class="dn-card dn-coord-wave" hidden></div>
        <div id="dn-coord-setup-hint" class="dn-callout" hidden>
          <div id="dn-coord-setup-text" style="font-weight:600;"></div>
          <div><a href="settings" class="dn-btn">Open Settings</a></div>
        </div>

        <div id="dn-coord-manual-panel" class="dn-card dn-hidden">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
            <h2 style="margin:0;font-size:16px;">Manual Heat Results</h2>
            <div style="display:flex;gap:8px;">
              <button id="dn-coord-manual-cancel" type="button" class="dn-btn">Cancel</button>
              <button id="dn-coord-manual-save" type="button" class="dn-btn dn-btn-primary">Save Results</button>
            </div>
          </div>
          <div id="dn-coord-manual-inputs" class="dn-grid"></div>
        </div>

        <div class="dn-coord-grid">
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:var(--dn-muted);">Current Heat Lanes</div>
            <div id="dn-coord-lanes" style="display:flex;flex-direction:column;gap:10px;"></div>
          </div>
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div class="dn-card">
              <div style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:var(--dn-muted);margin-bottom:6px;">Timer</div>
              <div id="dn-coord-timer" style="font-size:13px;">Connecting…</div>
            </div>
            <div id="dn-coord-rounds-manager" class="dn-card dn-stack" style="gap:10px;" data-props="${JSON.stringify({
              useSubgroups: ctx.settings.boolean('use-subgroups'),
              runsPerLane: ctx.settings.integer('derbynext-runs-per-lane', 1),
              hasPlaylist: await (async () => {
                try {
                  return Number(await ctx.db.value<number>('SELECT COUNT(*) AS n FROM Playlist') ?? 0) > 0;
                } catch {
                  return false;
                }
              })(),
              replay: {
                skipback: ctx.settings.string('replay-skipback', '4000'),
                showings: ctx.settings.string('replay-num-showings', '2'),
                rate: ctx.settings.string('replay-rate', '50'),
              },
            })}"></div>
            <div id="dn-coord-tools" class="dn-card dn-stack" style="gap:10px;"></div>
          </div>
        </div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Race Console', activeNav: 'coordinator' }, body)));
  });

  router.get('/ondeck', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if (hosted() && (perms & (Permission.ViewRaceResults | Permission.PresentAwards)) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in to view upcoming heats.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Up Next', activeNav: 'ondeck' }, denied)));
      return;
    }
    const body = html`
      <div id="dn-ondeck-root" style="display:flex;flex-direction:column;gap:16px;">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
          <div>
            <div style="font-size:12px;color:var(--dn-muted);">During Race</div>
            <h1 style="margin:4px 0 0;font-size:22px;">Up Next</h1>
          </div>
          <span id="dn-ondeck-next" class="dn-pill dn-mono">Loading…</span>
        </div>
        <div id="dn-ondeck-heats" class="dn-grid"></div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Up Next', activeNav: 'ondeck' }, body)));
  });

  router.get('/standings', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.ViewRaceResults) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in to view race standings.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Results', activeNav: 'standings' }, denied)));
      return;
    }

    const body = html`
      <div id="dn-standings-root" style="display:flex;flex-direction:column;gap:16px;">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
          <div>
            <div style="font-size:12px;color:var(--dn-muted);">After Race</div>
            <h1 style="margin:4px 0 0;font-size:22px;">Results</h1>
          </div>
          <select id="dn-standings-category" class="dn-select" style="width:auto;min-width:220px;"></select>
        </div>
        <div class="dn-card" style="padding:0;overflow-x:auto;">
          <table style="width:100%;border-collapse:collapse;font-size:13px;">
            <thead>
              <tr style="border-bottom:1px solid var(--dn-border);text-align:left;color:var(--dn-muted);font-size:12px;">
                <th style="padding:10px 14px;">Place</th>
                <th style="padding:10px 14px;">Car #</th>
                <th style="padding:10px 14px;">Racer</th>
                <th style="padding:10px 14px;">Car Name</th>
                <th style="padding:10px 14px;">Group</th>
                <th style="padding:10px 14px;">Heats</th>
                <th style="padding:10px 14px;">Avg / Pts</th>
                <th style="padding:10px 14px;">Best</th>
                <th style="padding:10px 14px;">Worst</th>
              </tr>
            </thead>
            <tbody id="dn-standings-body"></tbody>
          </table>
        </div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Results', activeNav: 'standings' }, body)));
  });

  router.get('/settings', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.SetUp) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as Race Coordinator to edit settings or generate schedules.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Settings', activeNav: 'settings' }, denied)));
      return;
    }

    const body = html`
      <div id="dn-settings-root" style="display:flex;flex-direction:column;gap:16px;">
        <div>
          <div style="font-size:12px;color:var(--dn-muted);">Tools</div>
          <h1 style="margin:4px 0 0;font-size:22px;">Settings</h1>
        </div>
        <div class="dn-coord-grid">
<div id="dn-settings-more" style="grid-column:1/-1"></div>

          <div class="dn-card" style="display:flex;flex-direction:column;gap:10px;">
            <h2 style="margin:0;font-size:16px;">Round Schedules</h2>
            <div id="dn-settings-lanes-needed" class="dn-callout" hidden>
              <div style="font-weight:600;">How many lanes does your track have?</div>
              <div style="font-size:12px;color:var(--dn-muted);">Schedules are made for a number of lanes. Connecting the timer sets this for you, or set it here.</div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                <input id="dn-settings-lanes-quick" type="number" min="1" max="12" value="4" class="dn-input" style="max-width:90px;" aria-label="Number of lanes" />
                <button type="button" id="dn-settings-lanes-save" class="dn-btn dn-btn-primary">Set Lanes</button>
              </div>
            </div>
            <div id="dn-settings-rounds" style="display:flex;flex-direction:column;gap:8px;"></div>
          </div>
        </div>
        ${currentRace() ? '' : html`
        <form id="dn-local-timer-form" class="dn-card" style="display:flex;flex-direction:column;gap:12px;">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 style="margin:0;font-size:16px;">Track Timer on This Computer</h2>
              <div style="font-size:12px;color:var(--dn-muted);max-width:560px;margin-top:4px;">
                Plug the track's timer into this computer (USB, or a USB-to-serial adapter) and switch this on:
                DerbyNext finds the timer and runs it, with no other timer software.
              </div>
            </div>
            <label class="dn-switch">
              <input id="dn-local-timer-enabled" type="checkbox" />
              <span id="dn-local-timer-enabled-label">Off</span>
            </label>
          </div>
          <div id="dn-local-timer-status" class="dn-callout" hidden></div>
          <div class="dn-sim-grid">
            <label class="dn-kiosk-field"><span>Port</span>
              <select id="dn-local-timer-port" class="dn-select"></select>
            </label>
            <label class="dn-kiosk-field"><span>Timer model</span>
              <select id="dn-local-timer-model" class="dn-select"></select>
            </label>
          </div>
        </form>
        `}
        <form id="dn-sim-form" class="dn-card" style="display:flex;flex-direction:column;gap:12px;">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 style="margin:0;font-size:16px;">Simulated Timer</h2>
              <div style="font-size:12px;color:var(--dn-muted);max-width:560px;margin-top:4px;">
                DerbyNext plays the timer itself, racing each heat with made-up times, so you can rehearse
                or demonstrate a race without a track. Screens say the timer is simulated while it's on.
                It turns itself off if a real timer connects.
              </div>
            </div>
            <label class="dn-switch">
              <input id="dn-sim-enabled" type="checkbox" />
              <span id="dn-sim-enabled-label">Off</span>
            </label>
          </div>
          <div id="dn-sim-notice" class="dn-callout" hidden></div>
          <div class="dn-sim-grid">
            <label class="dn-kiosk-field"><span>Start each heat</span>
              <select id="dn-sim-start" class="dn-select">
                <option value="auto">By itself, after a pause</option>
                <option value="remote">With the Race Console's Start Heat button</option>
              </select>
            </label>
            <label class="dn-kiosk-field"><span>Pause before each heat (seconds)</span>
              <input id="dn-sim-delay" type="number" min="0" max="60" step="1" class="dn-input" />
            </label>
            <label class="dn-kiosk-field"><span>Fastest time (seconds)</span>
              <input id="dn-sim-min" type="number" min="1" max="9" step="0.1" class="dn-input" />
            </label>
            <label class="dn-kiosk-field"><span>Slowest time (seconds)</span>
              <input id="dn-sim-max" type="number" min="1" max="9.9" step="0.1" class="dn-input" />
            </label>
            <label class="dn-kiosk-field"><span>Cars that don't finish (%)</span>
              <input id="dn-sim-dnf" type="number" min="0" max="100" step="1" class="dn-input" />
            </label>
            <label class="dn-kiosk-field"><span>Heats with a tie for first (%)</span>
              <input id="dn-sim-tie" type="number" min="0" max="100" step="1" class="dn-input" />
            </label>
          </div>
        </form>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Settings', activeNav: 'settings' }, body)));
  });

  router.get('/kiosk-dashboard', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.PresentAwards) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as Race Coordinator to manage kiosk screens.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Screens', activeNav: 'kiosk-dashboard' }, denied)));
      return;
    }
    const urls = preferredUrls(req, ctx.site.configDir, url.protocol === 'https:');

    const body = html`
      <div id="dn-kiosks-root" style="display:flex;flex-direction:column;gap:16px;">
        <div>
          <div style="font-size:12px;color:var(--dn-muted);">During Race</div>
          <h1 style="margin:4px 0 0;font-size:22px;">Screens</h1>
        </div>
        <div class="dn-card" style="display:flex;flex-direction:column;gap:8px;">
          <div class="dn-section-label">Add a screen</div>
          <div style="font-size:13px;">On the TV, projector or tablet, open this address in a browser:</div>
          ${urls.map((u) => html`<div class="dn-mono dn-kiosk-url">${u}/kiosk</div>`)}
          <div style="font-size:13px;">It shows four letters. Type them here:</div>
          <form id="dn-pair-form" class="dn-pair-form">
            <input id="dn-pair-code" class="dn-input dn-pair-input" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABCD" maxlength="4" aria-label="The screen's code" />
            <button type="submit" class="dn-btn dn-btn-primary">Add Screen</button>
          </form>
          <div style="font-size:12px;color:var(--dn-muted);">The first screen becomes Main and follows the scenes; others show what Main shows until you choose. To keep a screen's identity if its network address changes, add <span class="dn-mono">?address=projector</span> (any name of your own).</div>
        </div>
        <div class="dn-card" style="display:flex;flex-direction:column;gap:10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><div class="dn-section-label">Scenes</div><a class="dn-btn" href="scenes">Edit Scenes</a></div>
          <div style="font-size:12px;color:var(--dn-muted);">A scene switches every screen at once, by name. The scenes start out with one screen, Main: name your screen Main, or add more names in Edit Scenes.</div>
          <div id="dn-kiosks-scenes" class="dn-scene-grid"></div>
        </div>
        <div class="dn-section-label">Screens</div>
        <div id="dn-kiosks-list" class="dn-grid"></div>
      </div>
      <datalist id="dn-kiosk-names"></datalist>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Screens', activeNav: 'kiosk-dashboard' }, body)));
  });

  router.get('/history', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.CheckInRacers) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as Race Coordinator to view race retrospective and lane bias.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Race Log', activeNav: 'history' }, denied)));
      return;
    }

    const body = html`
      <div id="dn-history-root" style="display:flex;flex-direction:column;gap:16px;">
        <div>
          <div style="font-size:12px;color:var(--dn-muted);">After Race</div>
          <h1 style="margin:4px 0 0;font-size:22px;">Race Log &amp; Lane Fairness</h1>
        </div>
        <div class="dn-card" style="display:flex;flex-direction:column;gap:12px;">
          <div id="dn-history-verdict" style="font-size:14px;font-weight:600;">Analyzing lane times…</div>
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;font-size:13px;">
              <thead>
                <tr style="border-bottom:1px solid var(--dn-border);text-align:left;color:var(--dn-muted);font-size:12px;">
                  <th style="padding:8px 12px;">Lane</th>
                  <th style="padding:8px 12px;">Runs</th>
                  <th style="padding:8px 12px;">DNFs</th>
                  <th style="padding:8px 12px;">Mean (s)</th>
                  <th style="padding:8px 12px;">Variance</th>
                </tr>
              </thead>
              <tbody id="dn-history-lanes"></tbody>
            </table>
          </div>
        </div>
        <div class="dn-card" style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:var(--dn-muted);">Recent Race Log</div>
          <div id="dn-history-events" style="display:flex;flex-direction:column;gap:6px;"></div>
        </div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Race Log', activeNav: 'history' }, body)));
  });

  router.get('/awards', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.PresentAwards) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as Race Coordinator to present awards.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Present Awards', activeNav: 'awards-presentation' }, denied)));
      return;
    }

    const body = html`
      <div id="dn-awards-root" style="display:flex;flex-direction:column;gap:16px;">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
          <div>
            <div style="font-size:12px;color:var(--dn-muted);">After Race</div>
            <h1 style="margin:4px 0 0;font-size:22px;">Present Awards</h1>
          </div>
          <div class="dn-toolbar">
            <button id="dn-awards-clear-btn" type="button" class="dn-btn">Stop Presenting</button>
            <button id="dn-awards-reveal-btn" type="button" class="dn-btn dn-btn-primary">Reveal Winner</button>
          </div>
        </div>
        <div id="dn-awards-no-kiosk" class="dn-callout" hidden>No screen is showing award presentations. Choose the Award Presentations display (or the Awards scene) on the <a href="kiosk-dashboard">Screens</a>.</div>
        <div id="dn-awards-current" class="dn-card"></div>
        <div id="dn-awards-list" class="dn-card" style="padding:0;"></div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Present Awards', activeNav: 'awards-presentation' }, body)));
  });

  router.get('/photos', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const repo = url.searchParams.get('repo') === 'car' ? 'car' : 'head';
    const activeNav = 'photos';
    const title = repo === 'car' ? 'Car Photos' : 'Racer Photos';
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.AssignRacerImage) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as Race Crew or Race Coordinator to manage photos.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title, activeNav }, denied)));
      return;
    }

    const other = repo === 'car' ? 'head' : 'car';
    const body = html`
      <div id="dn-photos-root" data-repo="${repo}" class="dn-photos">
        <div class="dn-photos-head">
          <div>
            <div style="font-size:12px;color:var(--dn-muted);">Before Race</div>
            <h1 style="margin:4px 0 0;font-size:22px;">${title}</h1>
          </div>
          <div class="dn-photos-actions">
            <div class="dn-segmented" role="tablist">
              <a href="photos?repo=head" class="${repo === 'head' ? 'active' : ''}" role="tab">Racers</a>
              <a href="photos?repo=car" class="${repo === 'car' ? 'active' : ''}" role="tab">Cars</a>
            </div>
            <button type="button" id="dn-photos-upload-btn" class="dn-btn dn-btn-primary">Upload Photos</button>
            <input id="dn-photos-file" type="file" accept="image/*" multiple hidden />
            <input id="dn-photos-file-one" type="file" accept="image/*" capture="environment" hidden />
          </div>
        </div>
        <div id="dn-photos-trouble" class="dn-callout" hidden></div>
        <div id="dn-photos-uploads" class="dn-photos-uploads" hidden></div>
        <div id="dn-photos-picking" class="dn-photos-picking" hidden>
          <img alt="" />
          <span>Tap a racer to give them this photo.</span>
          <button type="button" class="dn-btn" id="dn-photos-picking-cancel">Cancel</button>
        </div>
        <div class="dn-photos-layout">
          <section class="dn-card dn-photos-tray-card" aria-label="Photos not given to anyone">
            <div class="dn-photos-tray-head">
              <h2>Unassigned</h2>
              <span id="dn-photos-tray-count" class="dn-pill"></span>
            </div>
            <div id="dn-photos-tray" class="dn-photos-tray"></div>
            <p class="dn-photos-hint">Drag a photo onto a ${repo === 'car' ? 'car' : 'racer'}, or tap it and then tap them. Drop picture files anywhere to upload.</p>
          </section>
          <section class="dn-photos-racers">
            <div class="dn-card dn-photos-filters">
              <input id="dn-photos-search" type="search" class="dn-input" placeholder="Search by name or car #" />
              <select id="dn-photos-show" class="dn-select" aria-label="Show">
                <option value="all">Everyone</option>
                <option value="missing">Needs a photo</option>
                <option value="done">Has a photo</option>
              </select>
              <select id="dn-photos-sort" class="dn-select" aria-label="Sort by">
                <option value="name">By name</option>
                <option value="group">By group</option>
                <option value="car">By car #</option>
              </select>
              <span id="dn-photos-progress" class="dn-photos-progress"></span>
            </div>
            <div id="dn-photos-grid" class="dn-photos-grid"></div>
          </section>
        </div>
        <div class="dn-photos-foot">
          <a href="photos?repo=${other}">${other === 'car' ? 'Car photos' : 'Racer photos'}</a>
        </div>
        <div id="dn-photos-drop" class="dn-photos-drop" hidden><div>Drop pictures to upload</div></div>
        <dialog id="dn-photo-editor" class="dn-photo-editor">
          <form method="dialog" class="dn-photo-editor-inner">
            <header>
              <div>
                <div id="dn-photo-editor-name" class="dn-mono" style="font-size:12px;color:var(--dn-muted);"></div>
                <div id="dn-photo-editor-who" style="font-weight:700;"></div>
              </div>
              <button type="submit" class="dn-btn" value="close" aria-label="Close">Close</button>
            </header>
            <div id="dn-photo-editor-stage" class="dn-photo-stage">
              <img id="dn-photo-editor-img" alt="" draggable="false" />
              <div id="dn-photo-editor-crop" class="dn-crop" hidden>
                <span class="dn-crop-h nw" data-h="nw"></span><span class="dn-crop-h ne" data-h="ne"></span>
                <span class="dn-crop-h sw" data-h="sw"></span><span class="dn-crop-h se" data-h="se"></span>
              </div>
            </div>
            <p class="dn-photos-hint" style="margin:0;">Drag on the picture to choose what to keep.</p>
            <footer>
              <button type="button" class="dn-btn" data-edit="rotate-left" title="Rotate left">⟲ Rotate</button>
              <button type="button" class="dn-btn" data-edit="rotate-right" title="Rotate right">⟳ Rotate</button>
              <button type="button" class="dn-btn" data-edit="square">Square</button>
              <button type="button" class="dn-btn dn-btn-primary" data-edit="crop" disabled>Crop</button>
              <span style="flex:1"></span>
              <button type="button" class="dn-btn" data-edit="unassign" hidden>Take Away</button>
              <button type="button" class="dn-btn dn-btn-danger" data-edit="delete">Delete Photo</button>
            </footer>
          </form>
        </dialog>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title, activeNav }, body)));
  });

  router.get('/judging', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.Judging) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in as a Judge or Race Coordinator to assign design awards.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Judging', activeNav: 'judging' }, denied)));
      return;
    }

    const body = html`
      <div class="dn-stack">
        <div class="dn-page-head"><div><div class="phase">During Race</div><h1>Design Judging</h1>
          <p>Give design awards, and run the ballot for awards voted on.</p></div></div>
        <div id="dn-judging-root" class="dn-stack"></div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Judging', activeNav: 'judging' }, body)));
  });

  router.get('/racer-results', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.ViewRaceResults) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in to view racer heat results.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Racer Times', activeNav: 'racer-results' }, denied)));
      return;
    }

    const body = html`
      <div id="dn-racer-results-root" style="display:flex;flex-direction:column;gap:16px;">
        <div>
          <div style="font-size:12px;color:var(--dn-muted);">During Race</div>
          <h1 style="margin:4px 0 0;font-size:22px;">Racer Times</h1>
        </div>
        <div class="dn-card">
          <input id="dn-rr-search" type="search" class="dn-input" placeholder="Search by racer name, car #, or group…" />
        </div>
        <div id="dn-rr-list" class="dn-grid"></div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Racer Times', activeNav: 'racer-results' }, body)));
  });

  router.get('/export', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    const needed = hosted() ? Permission.CheckInRacers : Permission.ViewRaceResults;
    if ((perms & needed) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in to export race results.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Download Results', activeNav: 'export' }, denied)));
      return;
    }

    const body = html`
      <div id="dn-export-root" data-snapshot="${(perms & Permission.SetUp) !== 0 ? '1' : ''}" style="display:flex;flex-direction:column;gap:16px;">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
          <div>
            <div style="font-size:12px;color:var(--dn-muted);">After Race</div>
            <h1 style="margin:4px 0 0;font-size:22px;">Download Results</h1>
          </div>
          <div id="dn-export-whole" class="dn-toolbar"></div>
        </div>
        <div id="dn-export-sheets" class="dn-grid"></div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Download Results', activeNav: 'export' }, body)));
  });

  router.get('/print', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.AssignRacerImage) === 0) {
      const denied = html`
        <div class="dn-card" style="max-width:460px;margin:24px auto;">
          <h1 style="margin:0 0 8px;font-size:18px;">Sign In Required</h1>
          <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Sign in to generate printable passes, tags, and certificates.</p>
          <a href="login" class="dn-btn dn-btn-primary">Sign In</a>
        </div>
      `;
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Printing', activeNav: 'print' }, denied)));
      return;
    }

    const body = await printablesBody(ctx, Boolean(await loadPdfkit()));
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Printing', activeNav: 'print' }, body)));
  });

  router.get('/about', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    if (!built) return false;
    const { ctx } = built;
    const ver = version();
    const urls = preferredUrls(req, ctx.site.configDir, url.protocol === 'https:');
    const body = html`
      <div id="dn-about-root" style="display:flex;flex-direction:column;gap:16px;">
        <div>
          <div style="font-size:12px;color:var(--dn-muted);">Tools</div>
          <h1 style="margin:4px 0 0;font-size:22px;">About DerbyNext</h1>
        </div>
        <div class="dn-grid">
          <div class="dn-card">
            <div style="font-size:12px;color:var(--dn-muted);">Server</div>
            <div style="font-size:18px;font-weight:700;margin-top:4px;">DerbyNext ${ver.branch}-${ver.revision}</div>
            <div style="font-size:12px;color:var(--dn-muted);margin-top:4px;">Node.js ${process.version} · ${ver.date}</div>
          </div>
          <div class="dn-card">
            <div style="font-size:12px;color:var(--dn-muted);">Venue URLs</div>
            <div style="display:flex;flex-direction:column;gap:4px;margin-top:6px;">
              ${urls.map((u) => html`<a href="${u}" class="dn-mono" style="font-size:12px;color:var(--dn-link);">${u}</a>`)}
            </div>
          </div>
        </div>
      </div>
    `;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'About', activeNav: 'about' }, body)));
  });
}
