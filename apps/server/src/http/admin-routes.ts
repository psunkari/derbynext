// The site admin's pages (step 4), at the top of the site, outside any race:
//
//   GET  /admin?status=…               the races (pending first), filtered by status
//   GET  /admin/race/<slug>            one race: its request, racers, Owners, caps, actions, log
//   POST /admin/race/<slug>/decide     approve or decline (status, note)
//   POST /admin/race/<slug>/open       close an approved race, or reopen a closed one (open=0|1, note)
//   POST /admin/race/<slug>/caps       racers, media_mb
//   POST /admin/race/<slug>/address    move the race to another address (to)
//   POST /admin/race/<slug>/delete     delete the race and all its data (confirm: its address)
//   POST /admin/race/<slug>/help       open the race as its Owner for 8 hours (logged), then go there
//   GET  /admin/log                    everything site admins did
//
// Only signed-in accounts listed in DERBYNEXT_ADMIN_EMAILS (Cloud IAP in front
// of /admin too, once deployed). Changes go back with ?msg=…; the account
// cookie is SameSite=Lax, so another site's form can't post here as an admin.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { ACCOUNT_COOKIE, type Account, type Accounts } from '../accounts/accounts.ts';
import { ADMIN_REFUSALS, type AdminLogEntry, type AdminRace, type AdminRefusal, isSiteAdmin, SiteAdmin } from '../accounts/site-admin.ts';
import { cookieValue } from '../session/node-sessions.ts';
import { renderSiteShell, type SiteNavGroup } from '../ui/site-shell.ts';
import { siteOrigin } from './account-routes.ts';
import { escapeHtml } from './html.ts';
import type { RaceStatus } from './race-context.ts';
import { sendHtml } from './router.ts';

const STATUSES: RaceStatus[] = ['pending', 'approved', 'declined', 'closed'];
const STATUS_NAME: Record<RaceStatus, string> = { pending: 'Waiting', approved: 'Open', declined: 'Declined', closed: 'Closed' };
const STATUS_BADGE: Record<RaceStatus, string> = { pending: 'warn', approved: 'ok', declined: 'err', closed: '' };
const DONE: Record<string, string> = {
  approved: 'Approved; its Owners were told.', declined: 'Declined; its Owners were told.', closed: 'Closed: only its team sees it now.',
  reopened: 'Reopened.', caps: 'Caps changed.', address: 'Address changed. Its paired devices need pairing again.', deleted: 'Race deleted.',
};

const e = (x: unknown) => escapeHtml(x === null || x === undefined ? '' : String(x));
const when = (d: Date | null) => d ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';

const ADMIN_NAV: SiteNavGroup[] = [
  {
    label: 'Site Admin',
    items: [
      { id: 'races', label: 'All Races', href: '/admin' },
      { id: 'pending', label: 'Waiting for Approval', href: '/admin?status=pending' },
      { id: 'log', label: 'Admin Log', href: '/admin/log' },
    ],
  },
  {
    label: 'Account',
    items: [
      { id: 'account', label: 'Your Account', href: '/account' },
      { id: 'new-race', label: 'Ask for a Race', href: '/account/new-race' },
    ],
  },
];

function page(title: string, body: string, opts: { activeNav?: string; account?: Account | null; backHref?: string } = {}): string {
  const footer = opts.account
    ? `<span>${e(opts.account.name || opts.account.email)}</span><a href="/account" class="dn-link">Account</a>`
    : undefined;
  return renderSiteShell({
    title,
    subtitle: 'Site Admin',
    titleSuffix: 'DerbyNext admin',
    navGroups: opts.account ? ADMIN_NAV : undefined,
    activeNav: opts.activeNav,
    narrow: !opts.account,
    sidebarFooter: footer,
  }, `<div class="dn-page-head"><h1>${e(title)}</h1>${opts.backHref ? `<a class="dn-btn dn-btn-sm" href="${e(opts.backHref)}">← Back to Races</a>` : ''}</div><div class="dn-stack">${body}</div>`);
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16_384) throw new Error('form too large');
  }
  return new URLSearchParams(body);
}

function back(res: ServerResponse, location: string, msg: string, error = false): void {
  res.writeHead(303, { location: `${location}${location.includes('?') ? '&' : '?'}${error ? 'err' : 'msg'}=${encodeURIComponent(msg)}`, 'cache-control': 'no-store' });
  res.end();
}

function notice(url: URL): string {
  const msg = url.searchParams.get('msg');
  const err = url.searchParams.get('err') as AdminRefusal | null;
  if (err && ADMIN_REFUSALS[err]) return `<div class="dn-alert err" role="alert"><strong>${e(ADMIN_REFUSALS[err])}</strong></div>`;
  if (msg && DONE[msg]) return `<div class="dn-alert ok" role="status">${e(DONE[msg])}</div>`;
  return '';
}

function statusBadge(status: RaceStatus): string {
  const cls = STATUS_BADGE[status];
  return `<span class="dn-badge${cls ? ` ${cls}` : ''}">${STATUS_NAME[status]}</span>`;
}

function logTable(entries: AdminLogEntry[], withRace: boolean): string {
  if (!entries.length) return '<p class="dn-muted" style="margin:0">Nothing yet.</p>';
  return `<div class="dn-table-wrap"><table class="dn-table"><thead><tr><th>When</th>${withRace ? '<th>Race</th>' : ''}<th>Who</th><th>What</th><th>Detail</th></tr></thead><tbody>${entries.map((l) =>
    `<tr><td class="dn-mono">${e(when(l.at))}</td>${withRace ? `<td>${e(l.slug)}</td>` : ''}<td>${e(l.admin)}</td><td>${e(l.action)}</td><td>${e(l.detail)}</td></tr>`).join('')}</tbody></table></div>`;
}

function raceRow(r: AdminRace): string {
  return `<tr><td><a class="dn-link dn-mono" href="/admin/race/${e(r.slug)}">${e(r.slug)}</a></td><td><strong>${e(r.name)}</strong>${r.club ? `<div class="sub">${e(r.club)}</div>` : ''}</td><td class="dn-mono">${e(r.date)}</td>
<td>${statusBadge(r.status)}</td><td class="dn-mono">${r.racers} / ${r.maxRacers}<div class="sub">${Math.round(r.mediaBytes / 1048576)} / ${r.maxMediaMb} MB</div></td><td>${e(r.owners.join(', '))}</td><td>${e(r.requestedBy)}<div class="sub">${e(when(r.created))}</div></td></tr>`;
}

function racePage(r: AdminRace, log: AdminLogEntry[], origin: string): string {
  const action = (path: string) => `/admin/race/${e(r.slug)}/${path}`;
  const note = '<input class="dn-input" name="note" maxlength="500" placeholder="Note to the Owners (optional)" style="flex:1;min-width:220px">';
  return `<div class="dn-card"><div class="dn-table-wrap"><table class="dn-table dn-kv">
<tr><th>Address</th><td><a class="dn-link dn-mono" href="/${e(r.slug)}/">${e(origin)}/${e(r.slug)}/</a></td></tr>
<tr><th>Status</th><td>${statusBadge(r.status)}${r.decided ? ` <span class="dn-muted">(${e(when(r.decided))})</span>` : ''}${r.decisionNote ? `: ${e(r.decisionNote)}` : ''}</td></tr>
<tr><th>Name</th><td>${e(r.name)}</td></tr><tr><th>Club</th><td>${e(r.club)}</td></tr>
<tr><th>Date</th><td class="dn-mono">${e(r.date)}</td></tr><tr><th>Time zone</th><td>${e(r.timeZone || 'the server\'s')}</td></tr>
<tr><th>Racers</th><td class="dn-mono">${r.racers} of ${r.maxRacers}${r.expectedRacers ? ` (expected ${r.expectedRacers})` : ''}</td></tr>
<tr><th>Photos and videos</th><td class="dn-mono">${(r.mediaBytes / 1048576).toFixed(1)} MB of ${r.maxMediaMb} MB</td></tr>
<tr><th>Owners</th><td>${e(r.owners.join(', ') || '—')}</td></tr>
<tr><th>Asked by</th><td>${e(r.requestedBy || '— (made by the server)')} on ${e(when(r.created))}</td></tr>
<tr><th>Note</th><td>${e(r.note || '—')}</td></tr>
</table></div></div>
${r.status === 'pending' || r.status === 'declined' ? `<div class="dn-card"><h2>Answer the request</h2>
<form method="post" action="${action('decide')}" class="dn-row">${note}
<button class="dn-btn dn-btn-primary" name="status" value="approved" type="submit">Approve</button>
${r.status === 'pending' ? '<button class="dn-btn dn-btn-danger" name="status" value="declined" type="submit">Decline</button>' : ''}</form></div>` : ''}
${r.status === 'approved' || r.status === 'closed' ? `<div class="dn-card"><h2>${r.status === 'approved' ? 'Close the race' : 'Reopen the race'}</h2>
<p class="dn-muted" style="margin:0 0 12px">${r.status === 'approved' ? 'Closing takes the race back to its team only: families and the public can\'t reach it until it\'s reopened.' : 'Reopening opens it to families and the public again.'}</p>
<form method="post" action="${action('open')}" class="dn-row"><input type="hidden" name="open" value="${r.status === 'approved' ? '0' : '1'}">${note}
<button class="dn-btn ${r.status === 'approved' ? '' : 'dn-btn-primary'}" type="submit">${r.status === 'approved' ? 'Close' : 'Reopen'}</button></form></div>` : ''}
<div class="dn-card"><h2>Help the organizer</h2><p class="dn-muted" style="margin:0 0 12px">Opens the race as its Owner for 8 hours. Every page there says so, and its Owners see it in their admin log.</p>
<form method="post" action="${action('help')}"><button class="dn-btn dn-btn-primary" type="submit">Open as Owner</button></form></div>
<div class="dn-card"><h2>Caps</h2><form method="post" action="${action('caps')}" class="dn-row" style="align-items:flex-end">
<label class="dn-field" style="width:140px"><span>Racers</span><input class="dn-input" type="number" name="racers" min="1" max="5000" value="${r.maxRacers}" required></label>
<label class="dn-field" style="width:160px"><span>Media (MB)</span><input class="dn-input" type="number" name="media_mb" min="1" max="1000000" value="${r.maxMediaMb}" required></label>
<button class="dn-btn" type="submit">Save caps</button></form></div>
<div class="dn-card"><h2>Change the address</h2><p class="dn-muted" style="margin:0 0 12px">Old links and printed QR codes stop working; paired devices need pairing again.</p>
<form method="post" action="${action('address')}" class="dn-row" style="align-items:flex-end"><label class="dn-field" style="flex:1;min-width:200px;max-width:320px"><span>New address</span><div class="dn-slug-wrap"><span class="dn-slug-prefix">/</span><input class="dn-input" name="to" required pattern="[a-z0-9][a-z0-9-]{1,38}[a-z0-9]" maxlength="40" placeholder="new-slug"></div></label>
<button class="dn-btn" type="submit">Change address</button></form></div>
<div class="dn-card dn-danger-card"><h2>Delete the race</h2><p class="dn-muted" style="margin:0 0 12px">Deletes the race and everything in it — racers, results, photos, its team's roles — for good.</p>
<form method="post" action="${action('delete')}" class="dn-row" style="align-items:flex-end"><label class="dn-field" style="flex:1;min-width:200px;max-width:320px"><span>Type <strong>${e(r.slug)}</strong> to confirm</span><input class="dn-input" name="confirm" required autocomplete="off"></label>
<button class="dn-btn dn-btn-danger" type="submit">Delete for good</button></form></div>
<div class="dn-card"><h2>Admin log for this race</h2>${logTable(log, false)}</div>`;
}

/**
 * Handles /admin…; false if the address isn't one of these. folder: a race's
 * folder on disk by address (moved or deleted with the race).
 */
export async function adminRoutes(req: IncomingMessage, res: ServerResponse, accounts: Accounts,
  folder: (slug: string) => Promise<string | null>): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://derbynext.invalid');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path !== '/admin' && !path.startsWith('/admin/')) return false;
  if (process.env.DERBYNEXT_REQUIRE_IAP === '1') {
    const iapEmail = req.headers['x-goog-authenticated-user-email'];
    const iapJwt = req.headers['x-goog-iap-jwt-assertion'];
    if (!iapEmail && !iapJwt) {
      sendHtml(res, 403, page('Admin access', '<div class="dn-alert err">Cloud IAP sign-in is required for admin pages.</div>'));
      return true;
    }
  }
  const account = await accounts.sessionAccount(cookieValue(req.headers.cookie, ACCOUNT_COOKIE));
  if (!account) {
    res.writeHead(303, { location: `/account?next=${encodeURIComponent(url.pathname + url.search)}` });
    res.end();
    return true;
  }
  if (!isSiteAdmin(account)) {
    sendHtml(res, 403, page('Not a site admin', `<div class="dn-alert err">${e(account.email)} isn't one of this site's admins. <a class="dn-link" href="/account">Back to your account</a>.</div>`));
    return true;
  }
  const admin = new SiteAdmin(accounts, folder);
  const method = req.method ?? 'GET';

  if (path === '/admin' && method === 'GET') {
    const status = url.searchParams.get('status') as RaceStatus | null;
    const validStatus = status && STATUSES.includes(status) ? status : undefined;
    const races = await admin.races(validStatus);
    const pills = `<div class="dn-row">
      <a class="dn-filter-pill${!validStatus ? ' active' : ''}" href="/admin">All</a>
      ${STATUSES.map((s) => `<a class="dn-filter-pill${validStatus === s ? ' active' : ''}" href="/admin?status=${s}">${STATUS_NAME[s]}</a>`).join('')}
    </div>`;
    sendHtml(res, 200, page(validStatus ? `Races: ${STATUS_NAME[validStatus]}` : 'Races', `${notice(url)}${pills}
<div class="dn-card">${races.length ? `<div class="dn-table-wrap"><table class="dn-table"><thead><tr><th>Address</th><th>Name</th><th>Date</th><th>Status</th><th>Racers</th><th>Owners</th><th>Asked by</th></tr></thead>
<tbody>${races.map(raceRow).join('')}</tbody></table></div>` : '<p class="dn-muted" style="margin:0">No races.</p>'}</div>`,
    { activeNav: validStatus === 'pending' ? 'pending' : 'races', account }));
    return true;
  }

  if (path === '/admin/log' && method === 'GET') {
    sendHtml(res, 200, page('Admin log', `<div class="dn-card">${logTable(await admin.logEntries(undefined, 500), true)}</div>`,
      { activeNav: 'log', account }));
    return true;
  }

  const m = /^\/admin\/race\/([a-z0-9-]+)(?:\/([a-z]+))?$/.exec(path);
  if (m) {
    const slug = m[1]!;
    const verb = m[2];
    const here = `/admin/race/${slug}`;
    if (!verb && method === 'GET') {
      const race = await admin.race(slug);
      if (!race) {
        sendHtml(res, 404, page('No such race', `<div class="dn-card"><p style="margin:0">There's no race at /${e(slug)}/.</p></div>`, { activeNav: 'races', account, backHref: '/admin' }));
        return true;
      }
      sendHtml(res, 200, page(race.name || slug, notice(url) + racePage(race, await admin.logEntries(race.id), siteOrigin(req)),
        { activeNav: 'races', account, backHref: '/admin' }));
      return true;
    }
    if (verb && method === 'POST') {
      const form = await readForm(req);
      const note = (form.get('note') ?? '').trim().slice(0, 500);
      let refused: AdminRefusal | null = null;
      let done = '';
      switch (verb) {
        case 'decide': {
          const status = form.get('status') === 'approved' ? 'approved' : 'declined';
          refused = await admin.decide(account, slug, status, note, siteOrigin(req));
          done = status;
          break;
        }
        case 'open': {
          const open = form.get('open') === '1';
          refused = await admin.setOpen(account, slug, open, note);
          done = open ? 'reopened' : 'closed';
          break;
        }
        case 'caps':
          refused = await admin.setCaps(account, slug, Number(form.get('racers')), Number(form.get('media_mb')));
          done = 'caps';
          break;
        case 'address': {
          const to = (form.get('to') ?? '').trim().toLowerCase();
          refused = await admin.rename(account, slug, to);
          if (!refused) return back(res, `/admin/race/${to}`, 'address'), true;
          break;
        }
        case 'delete':
          refused = await admin.remove(account, slug, form.get('confirm') ?? '');
          if (!refused) return back(res, '/admin', 'deleted'), true;
          break;
        case 'help':
          refused = await admin.help(account, slug);
          if (!refused) {
            res.writeHead(303, { location: `/${slug}/`, 'cache-control': 'no-store' });
            res.end();
            return true;
          }
          break;
        default:
          sendHtml(res, 404, page('Not Found', '<div class="dn-card"><p style="margin:0">There is no such page.</p></div>', { account, backHref: '/admin' }));
          return true;
      }
      if (refused) back(res, refused === 'missing' ? '/admin' : here, refused, true);
      else back(res, here, done);
      return true;
    }
  }

  sendHtml(res, 404, page('Not Found', '<div class="dn-card"><p style="margin:0">There is no such page.</p></div>', { account, backHref: '/admin' }));
  return true;
}
