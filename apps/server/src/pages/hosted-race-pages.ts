// A hosted race's own pages for who helps run it (only when hosted):
//
//   GET  people                 the race's Owners, Coordinators and Crew, and invites waiting
//   POST people/invite          Owner: emails an invite (email, role)
//   POST people/role            Owner: changes someone's role (account, role)
//   POST people/remove          Owner: takes away someone's role (account)
//   POST people/revoke          Owner: cancels an invite (invite)
//   GET  devices                Owner or Coordinator: the paired devices, and a form to pair one
//   POST devices/pair           pairs the device showing a code (code, kind, name)
//   POST devices/unpair         unpairs a device (device)
//   GET  pair                   on the device: the code to pair it, or what it's paired as
//   GET  pair/status            the device's page asks whether it's paired yet
//   POST help/end               a site admin helping as Owner is done (back to /admin)
//
// Changes go back to the page with ?msg=… saying what happened. The account
// cookie is SameSite=Lax, so another site's form can't post as someone here.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { isEmail, isRaceRole, RACE_ROLES, ROLE_NAME } from '../accounts/accounts.ts';
import { DEVICE_COOKIE, DEVICE_KIND_NAME, DEVICE_KINDS, isDeviceKind } from '../accounts/devices.ts';
import { accessAtRace, DEVICE_JOB, deviceKioskAddress, hostedAccounts, hostedDevices, type RaceAccess, runsRace } from '../accounts/race-access.ts';
import type { AppContext } from '../app-context.ts';
import { hosted } from '../db/race-db.ts';
import { siteOrigin } from '../http/account-routes.ts';
import { html, type Html } from '../http/html.ts';
import { clientIp, rateLimiter, sendRateLimited } from '../http/rate-limit.ts';
import { basePath, currentRace } from '../http/race-context.ts';
import type { Router } from '../http/router.ts';
import { BodyTooLargeError, sendHtml, sendJson } from '../http/router.ts';
import { cookieValue } from '../session/node-sessions.ts';
import { SiteAdmin } from '../accounts/site-admin.ts';
import { renderShell } from '../ui/shell.ts';
import { buildPageContext } from './modern.ts';
import type { PageContext } from './pages.ts';

const MESSAGES: Record<string, string> = {
  invited: 'Invite sent. It works once, for 48 hours.',
  'mail-failed': 'Couldn\'t send the invite email right now. Please check the address or try again in a moment.',
  'bad-email': 'That doesn\'t look like an email address.',
  changed: 'Role changed.',
  removed: 'Role taken away.',
  revoked: 'Invite cancelled.',
  'last-owner': 'A race needs at least one Owner: make someone else an Owner first.',
  missing: 'That person has no role here any more.',
  paired: 'Device paired.',
  'no-code': 'No device here is showing that code. Codes last 10 minutes: check the device for its current one.',
  unpaired: 'Device unpaired.',
};

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16_384) throw new BodyTooLargeError();
  }
  return new URLSearchParams(body);
}

function back(res: ServerResponse, page: string, msg: string): void {
  res.writeHead(303, { location: `${basePath()}${page}?msg=${encodeURIComponent(msg)}`, 'cache-control': 'no-store' });
  res.end();
}

function notice(url: URL): Html {
  const text = MESSAGES[url.searchParams.get('msg') ?? ''];
  return text ? html`<div class="dn-card" role="status" style="padding:10px 14px">${text}</div>` : html``;
}

function refused(ctx: PageContext, title: string, access: RaceAccess | null): Html {
  const signIn = `/account?next=${encodeURIComponent(basePath() + ctx.url.pathname.slice(1))}`;
  return html`<div class="dn-card" style="max-width:460px;margin:24px auto;">
    <h1 style="margin:0 0 8px;font-size:18px;">${title}</h1>
    <p style="margin:0 0 16px;font-size:13px;color:var(--dn-muted);">Only the race's Owners and Coordinators can use this page.</p>
    ${access?.account ? '' : html`<a href="${signIn}" class="dn-btn dn-btn-primary">Sign In</a>`}
  </div>`;
}

/** A time as the race's people read it (in its time zone). */
/** What site admins did at this race, for its Owners. */
async function adminActivity(raceId: number): Promise<Html> {
  const entries = await new SiteAdmin(hostedAccounts(), async () => null).logEntries(raceId, 50);
  return html`<div class="dn-card"><h2 style="margin-top:0;font-size:16px">Site admin activity</h2>
    ${entries.length ? html`<table class="dn-table" style="width:100%"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Detail</th></tr></thead>
    <tbody>${entries.map((l) => html`<tr><td>${when(l.at)}</td><td>${l.admin}</td><td>${l.action}</td><td>${l.detail}</td></tr>`)}</tbody></table>`
    : html`<p style="margin:0">The site's organizer hasn't changed anything here.</p>`}</div>`;
}

const when = (d: Date) => d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: currentRace()?.timeZone || undefined });

export function renderPeopleBody(opts: {
  url: URL;
  accountId: number;
  owner: boolean;
  members: { id: number; name: string; email: string; role: 'owner' | 'coordinator' | 'crew' }[];
  invites: { id: number; email: string; role: 'owner' | 'coordinator' | 'crew'; invitedBy: string; expires: Date }[];
  adminLog?: Html;
}): Html {
  const { url, accountId, owner, members, invites, adminLog } = opts;
  const roleSelect = (selected: string) => html`<select class="dn-select" name="role">${RACE_ROLES.map((r) =>
    html`<option value="${r}"${r === selected ? html` selected` : ''}>${ROLE_NAME[r]}</option>`)}</select>`;
  const adultAdmins = members.filter((m) => m.role === 'owner' || m.role === 'coordinator').length;
  const pendingAdmins = invites.filter((i) => i.role === 'owner' || i.role === 'coordinator').length;
  const twoDeepNotice = adultAdmins + pendingAdmins < 2
    ? html`<div class="dn-callout" role="status"><strong>Two-deep adult leadership recommended:</strong> Only one Owner or Coordinator is assigned so far. Invite a second registered adult leader (Owner or Coordinator) so at least two adults oversee race administration.</div>`
    : html``;
  return html`<div class="dn-stack">
    <div class="dn-page-head">
      <div><div class="phase">Manage</div><h1>People</h1>
        <p>Who helps run this race. Owners invite people and manage roles; Coordinators run the race; Crew check in cars and help on race day.</p></div>
      <div class="dn-segmented" role="tablist">
        <a href="people" class="active" role="tab">People</a>
        <a href="devices" role="tab">Devices</a>
      </div>
    </div>
    ${notice(url)}
    ${twoDeepNotice}
    <div class="dn-card"><table class="dn-table" style="width:100%">
      <thead><tr><th>Name</th><th>Email</th><th>Role</th>${owner ? html`<th></th>` : ''}</tr></thead>
      <tbody>${members.map((m) => html`<tr>
        <td>${m.name || '—'}${m.id === accountId ? ' (you)' : ''}</td><td>${m.email}</td>
        <td>${owner ? html`<form method="post" action="people/role" style="display:flex;gap:6px">
            <input type="hidden" name="account" value="${m.id}">${roleSelect(m.role)}<button class="dn-btn dn-btn-sm" type="submit">Change</button></form>`
          : ROLE_NAME[m.role]}</td>
        ${owner ? html`<td><form method="post" action="people/remove"><input type="hidden" name="account" value="${m.id}">
          <button class="dn-btn dn-btn-sm dn-btn-danger" type="submit">Remove</button></form></td>` : ''}
      </tr>`)}</tbody></table></div>
    ${owner ? html`<div class="dn-card"><h2 style="margin-top:0;font-size:16px">Invite an adult volunteer</h2>
      <form method="post" action="people/invite" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input class="dn-input" type="email" name="email" required placeholder="Adult volunteer email" autocomplete="off">
        ${roleSelect(adultAdmins + pendingAdmins < 2 ? 'coordinator' : 'crew')}
        <button class="dn-btn dn-btn-primary" type="submit">Send invite</button>
      </form>
      <p style="font-size:13px;color:var(--dn-muted)">Invite adult volunteers (18+) only — never enter youth email addresses. The invite works once, for 48 hours; send each volunteer their own invite rather than forwarding links.</p>
    </div>` : ''}
    ${invites.length ? html`<div class="dn-card"><h2 style="margin-top:0;font-size:16px">Invites waiting</h2>
      <table class="dn-table" style="width:100%"><thead><tr><th>Email</th><th>Role</th><th>Invited by</th><th>Until</th>${owner ? html`<th></th>` : ''}</tr></thead>
      <tbody>${invites.map((i) => html`<tr><td>${i.email}</td><td>${ROLE_NAME[i.role]}</td><td>${i.invitedBy}</td><td>${when(i.expires)}</td>
        ${owner ? html`<td><form method="post" action="people/revoke"><input type="hidden" name="invite" value="${i.id}">
          <button class="dn-btn dn-btn-sm" type="submit">Cancel</button></form></td>` : ''}</tr>`)}</tbody></table></div>` : ''}
    ${adminLog ?? ''}
  </div>`;
}

export function registerHostedRacePages(router: Router, app: AppContext): void {
  /** The page context and who's asking, for a hosted race's page; null when not hosted (not found). */
  const open = async (req: IncomingMessage, url: URL) => {
    if (!hosted() || !currentRace()) return null;
    const built = await buildPageContext(app, req, url);
    if (!built) return null;
    return { ctx: built.ctx, access: await accessAtRace(req) };
  };
  const send = (res: ServerResponse, ctx: PageContext, status: number, title: string, nav: string, body: Html) =>
    sendHtml(res, status, String(renderShell(ctx, { title, activeNav: nav }, body)));
  /** A POST from an Owner (or, with coordinators, also a Coordinator) at this race; null (and refused) otherwise. */
  const poster = async (req: IncomingMessage, res: ServerResponse, ownersOnly: boolean) => {
    if (!hosted() || !currentRace()) return false;
    const access = await accessAtRace(req);
    if (!runsRace(access) || (ownersOnly && access.role !== 'owner')) {
      sendJson(res, 403, { ok: false, code: 'notauthorized', message: ownersOnly ? 'Only an Owner can do this.' : 'Only an Owner or Coordinator can do this.' });
      return null;
    }
    return { access, form: await readForm(req) };
  };

  router.get('/people', async ({ req, res, url }) => {
    const opened = await open(req, url);
    if (!opened) return false;
    const { ctx, access } = opened;
    if (!runsRace(access)) return send(res, ctx, 403, 'People', 'people', refused(ctx, 'People', access));
    const accounts = hostedAccounts();
    const owner = access.role === 'owner';
    const members = await accounts.members(access.raceId);
    const invites = await accounts.pendingInvites(access.raceId);
    const body = renderPeopleBody({
      url,
      accountId: access.account.id,
      owner,
      members,
      invites,
      adminLog: owner ? await adminActivity(access.raceId) : undefined,
    });
    send(res, ctx, 200, 'People', 'people', body);
  });

  router.post('/people/invite', async ({ req, res }) => {
    const p = await poster(req, res, true);
    if (p === false) return false;
    if (!p) return;
    const lim = rateLimiter.allow('invite', String(p.access.raceId), 60, 60 * 60_000);
    if (!lim.ok) return sendRateLimited(res, lim.retryAfterSec);
    const email = (p.form.get('email') ?? '').trim();
    const role = p.form.get('role');
    if (!isEmail(email) || !isRaceRole(role)) return back(res, 'people', 'bad-email');
    try {
      await hostedAccounts().invite(p.access.raceId, currentRace()!.slug, email, role, p.access.account, siteOrigin(req));
    } catch {
      return back(res, 'people', 'mail-failed');
    }
    back(res, 'people', 'invited');
  });

  router.post('/people/role', async ({ req, res }) => {
    const p = await poster(req, res, true);
    if (p === false) return false;
    if (!p) return;
    const role = p.form.get('role');
    if (!isRaceRole(role)) return back(res, 'people', 'missing');
    const result = await hostedAccounts().setRole(p.access.raceId, Number(p.form.get('account')), role);
    back(res, 'people', result === 'ok' ? 'changed' : result);
  });

  router.post('/people/remove', async ({ req, res }) => {
    const p = await poster(req, res, true);
    if (p === false) return false;
    if (!p) return;
    const result = await hostedAccounts().removeRole(p.access.raceId, Number(p.form.get('account')));
    back(res, 'people', result === 'ok' ? 'removed' : result);
  });

  router.post('/people/revoke', async ({ req, res }) => {
    const p = await poster(req, res, true);
    if (p === false) return false;
    if (!p) return;
    await hostedAccounts().revokeInvite(p.access.raceId, Number(p.form.get('invite')));
    back(res, 'people', 'revoked');
  });

  router.post('/help/end', async ({ req, res }) => {
    if (!hosted() || !currentRace()) return false;
    const access = await accessAtRace(req);
    const slug = currentRace()!.slug;
    if (access?.account) await new SiteAdmin(hostedAccounts(), async () => null).endHelp(access.account, access.raceId, slug);
    res.writeHead(303, { location: `/admin/race/${slug}`, 'cache-control': 'no-store' });
    res.end();
  });

  router.get('/devices', async ({ req, res, url }) => {
    const opened = await open(req, url);
    if (!opened) return false;
    const { ctx, access } = opened;
    if (!runsRace(access)) return send(res, ctx, 403, 'Devices', 'people', refused(ctx, 'Devices', access));
    const devices = await hostedDevices().list(access.raceId);
    const pairUrl = `${siteOrigin(req)}${basePath()}pair`;
    const body = html`<div class="dn-stack">
      <div class="dn-page-head">
        <div><div class="phase">Manage</div><h1>Devices</h1>
          <p>Shared devices nobody signs in on: screens and tablets showing displays, the laptop running the Browser Timer, and photo stations.
          Each can do only its job. A device stays paired until you unpair it, or after 30 days without being used.</p></div>
        <div class="dn-segmented" role="tablist">
          <a href="people" role="tab">People</a>
          <a href="devices" class="active" role="tab">Devices</a>
        </div>
      </div>
      ${notice(url)}
      <div class="dn-card"><h2 style="margin-top:0;font-size:16px">Pair a device</h2>
        <p style="font-size:13px">On the device, open <strong>${pairUrl}</strong>. It shows a code: type it here.</p>
        <form method="post" action="devices/pair" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input class="dn-input" name="code" required placeholder="Code" autocomplete="off" autocapitalize="characters" maxlength="12" style="width:8em;text-transform:uppercase">
          <select class="dn-select" name="kind">${DEVICE_KINDS.map((k) => html`<option value="${k}">${DEVICE_KIND_NAME[k]}</option>`)}</select>
          <input class="dn-input" name="name" placeholder="Name (e.g. Gym projector)" maxlength="60">
          <button class="dn-btn dn-btn-primary" type="submit">Pair</button>
        </form></div>
      <div class="dn-card">${devices.length ? html`<table class="dn-table" style="width:100%">
        <thead><tr><th>Name</th><th>Job</th><th>Paired by</th><th>Paired</th><th>Last used</th><th></th></tr></thead>
        <tbody>${devices.map((d) => html`<tr><td>${d.name}</td><td>${DEVICE_KIND_NAME[d.kind]}</td><td>${d.pairedBy}</td>
          <td>${when(d.created)}</td><td>${when(d.touched)}</td>
          <td><form method="post" action="devices/unpair"><input type="hidden" name="device" value="${d.id}">
            <button class="dn-btn dn-btn-sm dn-btn-danger" type="submit">Unpair</button></form></td></tr>`)}</tbody></table>`
        : html`<p style="margin:0">No devices are paired.</p>`}</div>
    </div>`;
    send(res, ctx, 200, 'Devices', 'people', body);
  });

  router.post('/devices/pair', async ({ req, res }) => {
    const lim = rateLimiter.allow('pair', clientIp(req), 60, 10 * 60_000);
    if (!lim.ok) return sendRateLimited(res, lim.retryAfterSec);
    const p = await poster(req, res, false);
    if (p === false) return false;
    if (!p) return;
    const kind = p.form.get('kind');
    if (!isDeviceKind(kind)) return back(res, 'devices', 'no-code');
    const devices = hostedDevices();
    const name = (p.form.get('name') ?? '').trim().slice(0, 60)
      || `${DEVICE_KIND_NAME[kind]} ${(await devices.list(p.access.raceId)).filter((d) => d.kind === kind).length + 1}`;
    const device = await devices.pair(p.access.raceId, p.form.get('code') ?? '', kind, name, p.access.account);
    back(res, 'devices', device ? 'paired' : 'no-code');
  });

  router.post('/devices/unpair', async ({ req, res, url }) => {
    const p = await poster(req, res, false);
    if (p === false) return false;
    if (!p) return;
    const device = await hostedDevices().unpair(p.access.raceId, Number(p.form.get('device')));
    // A display leaves the Screens page with it
    if (device?.kind === 'display') {
      const built = await buildPageContext(app, req, url);
      await built?.ctx.db.run('DELETE FROM Kiosks WHERE address = :address', { address: deviceKioskAddress(device) });
    }
    back(res, 'devices', 'unpaired');
  });

  router.get('/pair', async ({ req, res, url }) => {
    const opened = await open(req, url);
    if (!opened || !opened.access) return false;
    const { ctx, access } = opened;
    const state = await hostedDevices().pairingState(access.raceId, cookieValue(req.headers.cookie, DEVICE_COOKIE));
    if (state.token) {
      // Long-lived: the server decides when a pairing ends (unpaired, or 30 days unused)
      const secure = siteOrigin(req).startsWith('https:') ? '; Secure' : '';
      res.setHeader('set-cookie', `${DEVICE_COOKIE}=${state.token}; Path=${basePath()}; HttpOnly; SameSite=Lax; Max-Age=${400 * 86400}${secure}`);
    }
    res.setHeader('cache-control', 'no-store');
    const body = state.state === 'paired'
      ? html`<div class="dn-card" style="max-width:520px;margin:48px auto;text-align:center">
          <h1 style="margin-top:0">${state.device.name}</h1>
          <p>This device is paired as a <strong>${DEVICE_KIND_NAME[state.device.kind]}</strong>.</p>
          <a class="dn-btn dn-btn-primary" href="${DEVICE_JOB[state.device.kind].page}">Go to its page</a>
        </div>`
      : html`<div class="dn-card" style="max-width:520px;margin:48px auto;text-align:center">
          <h1 style="margin-top:0">Pair this device</h1>
          <p>On the race's <strong>Screens</strong> or <strong>Devices</strong> page, an Owner or Coordinator types this code:</p>
          <div id="dn-pair-code" style="font:700 64px/1.2 ui-monospace,monospace;letter-spacing:.15em;margin:16px 0">${state.code}</div>
          <p style="font-size:13px;color:var(--dn-muted)">The code lasts 10 minutes; a new one appears after that. This page moves on by itself once the device is paired.</p>
        </div>
        <script>(function () {
          var until = ${String(state.expires.getTime())};
          setInterval(function () {
            if (Date.now() > until) { location.reload(); return; }
            fetch('pair/status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (s) {
              if (s.state === 'paired') location.href = s.page;
            }).catch(function () {});
          }, 3000);
        })();</script>`;
    sendHtml(res, 200, String(renderShell(ctx, { title: 'Pair this device', kioskOnly: true }, body)));
  });

  router.get('/pair/status', async ({ req, res }) => {
    if (!hosted() || !currentRace()) return false;
    const access = await accessAtRace(req);
    res.setHeader('cache-control', 'no-store');
    if (!access?.device) return sendJson(res, 200, { ok: true, state: 'waiting' });
    sendJson(res, 200, { ok: true, state: 'paired', kind: access.device.kind, page: DEVICE_JOB[access.device.kind].page });
  });
}
