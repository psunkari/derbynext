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
import { ACCOUNT_COOKIE, type Accounts } from '../accounts/accounts.ts';
import { ADMIN_REFUSALS, type AdminLogEntry, type AdminRace, type AdminRefusal, isSiteAdmin, SiteAdmin } from '../accounts/site-admin.ts';
import { cookieValue } from '../session/node-sessions.ts';
import { siteOrigin } from './account-routes.ts';
import { escapeHtml } from './html.ts';
import type { RaceStatus } from './race-context.ts';
import { sendHtml } from './router.ts';

const STATUSES: RaceStatus[] = ['pending', 'approved', 'declined', 'closed'];
const STATUS_NAME: Record<RaceStatus, string> = { pending: 'Waiting', approved: 'Open', declined: 'Declined', closed: 'Closed' };
const DONE: Record<string, string> = {
  approved: 'Approved; its Owners were told.', declined: 'Declined; its Owners were told.', closed: 'Closed: only its team sees it now.',
  reopened: 'Reopened.', caps: 'Caps changed.', address: 'Address changed. Its paired devices need pairing again.', deleted: 'Race deleted.',
};

const e = (x: unknown) => escapeHtml(x === null || x === undefined ? '' : String(x));
const when = (d: Date | null) => d ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)} — DerbyNext admin</title><link rel="stylesheet" href="/css/derbynext.css">
<style>.dn-admin table{border-collapse:collapse;width:100%}.dn-admin td,.dn-admin th{border-bottom:1px solid var(--dn-border,#ddd);padding:6px 8px;text-align:left;vertical-align:top}
.dn-admin form.inline{display:inline}.dn-admin section{margin:1.5rem 0}.dn-admin .msg{padding:8px 12px;border:1px solid var(--dn-border,#ccc);border-radius:6px}</style></head>
<body class="dn-admin"><main style="max-width:64rem;margin:1.5rem auto;padding:0 1rem">
<p><a href="/admin">Races</a> · <a href="/admin?status=pending">Waiting</a> · <a href="/admin/log">Admin log</a> · <a href="/account">Your account</a></p>
<h1>${e(title)}</h1>
${body}
</main></body></html>\n`;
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
  if (err && ADMIN_REFUSALS[err]) return `<p class="msg" role="alert"><strong>${e(ADMIN_REFUSALS[err])}</strong></p>`;
  if (msg && DONE[msg]) return `<p class="msg" role="status">${e(DONE[msg])}</p>`;
  return '';
}

function logTable(entries: AdminLogEntry[], withRace: boolean): string {
  if (!entries.length) return '<p>Nothing yet.</p>';
  return `<table><thead><tr><th>When</th>${withRace ? '<th>Race</th>' : ''}<th>Who</th><th>What</th><th>Detail</th></tr></thead><tbody>${entries.map((l) =>
    `<tr><td>${e(when(l.at))}</td>${withRace ? `<td>${e(l.slug)}</td>` : ''}<td>${e(l.admin)}</td><td>${e(l.action)}</td><td>${e(l.detail)}</td></tr>`).join('')}</tbody></table>`;
}

function raceRow(r: AdminRace): string {
  return `<tr><td><a href="/admin/race/${e(r.slug)}">${e(r.slug)}</a></td><td>${e(r.name)}<br><small>${e(r.club)}</small></td><td>${e(r.date)}</td>
<td>${STATUS_NAME[r.status]}</td><td>${r.racers} / ${r.maxRacers}<br><small>${Math.round(r.mediaBytes / 1048576)} / ${r.maxMediaMb} MB</small></td><td>${e(r.owners.join(', '))}</td><td>${e(r.requestedBy)}<br><small>${e(when(r.created))}</small></td></tr>`;
}

function racePage(r: AdminRace, log: AdminLogEntry[], origin: string): string {
  const action = (path: string) => `/admin/race/${e(r.slug)}/${path}`;
  const note = '<input name="note" maxlength="500" placeholder="Note to the Owners (optional)" style="width:24em">';
  return `<table>
<tr><th>Address</th><td><a href="/${e(r.slug)}/">${e(origin)}/${e(r.slug)}/</a></td></tr>
<tr><th>Status</th><td>${STATUS_NAME[r.status]}${r.decided ? ` (${e(when(r.decided))})` : ''}${r.decisionNote ? `: ${e(r.decisionNote)}` : ''}</td></tr>
<tr><th>Name</th><td>${e(r.name)}</td></tr><tr><th>Club</th><td>${e(r.club)}</td></tr>
<tr><th>Date</th><td>${e(r.date)}</td></tr><tr><th>Time zone</th><td>${e(r.timeZone || 'the server\'s')}</td></tr>
<tr><th>Racers</th><td>${r.racers} of ${r.maxRacers}${r.expectedRacers ? ` (expected ${r.expectedRacers})` : ''}</td></tr>
<tr><th>Photos and videos</th><td>${(r.mediaBytes / 1048576).toFixed(1)} MB of ${r.maxMediaMb} MB</td></tr>
<tr><th>Owners</th><td>${e(r.owners.join(', ') || '—')}</td></tr>
<tr><th>Asked by</th><td>${e(r.requestedBy || '— (made by the server)')} on ${e(when(r.created))}</td></tr>
<tr><th>Note</th><td>${e(r.note || '—')}</td></tr>
</table>
${r.status === 'pending' || r.status === 'declined' ? `<section><h2>Answer the request</h2>
<form method="post" action="${action('decide')}">${note}
<button name="status" value="approved" type="submit">Approve</button>
${r.status === 'pending' ? '<button name="status" value="declined" type="submit">Decline</button>' : ''}</form></section>` : ''}
${r.status === 'approved' || r.status === 'closed' ? `<section><h2>${r.status === 'approved' ? 'Close the race' : 'Reopen the race'}</h2>
<p>${r.status === 'approved' ? 'Closing takes the race back to its team only: families and the public can\'t reach it until it\'s reopened.' : 'Reopening opens it to families and the public again.'}</p>
<form method="post" action="${action('open')}"><input type="hidden" name="open" value="${r.status === 'approved' ? '0' : '1'}">${note}
<button type="submit">${r.status === 'approved' ? 'Close' : 'Reopen'}</button></form></section>` : ''}
<section><h2>Help the organizer</h2><p>Opens the race as its Owner for 8 hours. Every page there says so, and its Owners see it in their admin log.</p>
<form method="post" action="${action('help')}"><button type="submit">Open as Owner</button></form></section>
<section><h2>Caps</h2><form method="post" action="${action('caps')}">
<label>Racers <input type="number" name="racers" min="1" max="5000" value="${r.maxRacers}" required></label>
<label>Media (MB) <input type="number" name="media_mb" min="1" max="1000000" value="${r.maxMediaMb}" required></label>
<button type="submit">Save caps</button></form></section>
<section><h2>Change the address</h2><p>Old links and printed QR codes stop working; paired devices need pairing again.</p>
<form method="post" action="${action('address')}"><label>New address /<input name="to" required pattern="[a-z0-9][a-z0-9-]{1,38}[a-z0-9]" maxlength="40">/</label>
<button type="submit">Change address</button></form></section>
<section><h2>Delete the race</h2><p>Deletes the race and everything in it — racers, results, photos, its team's roles — for good.</p>
<form method="post" action="${action('delete')}"><label>Type <strong>${e(r.slug)}</strong> to confirm <input name="confirm" required autocomplete="off"></label>
<button type="submit">Delete for good</button></form></section>
<section><h2>Admin log for this race</h2>${logTable(log, false)}</section>`;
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
      sendHtml(res, 403, page('Admin access', '<p>Cloud IAP sign-in is required for admin pages.</p>'));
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
    sendHtml(res, 403, page('Not a site admin', `<p>${e(account.email)} isn't one of this site's admins.</p>`));
    return true;
  }
  const admin = new SiteAdmin(accounts, folder);
  const method = req.method ?? 'GET';

  if (path === '/admin' && method === 'GET') {
    const status = url.searchParams.get('status') as RaceStatus | null;
    const races = await admin.races(status && STATUSES.includes(status) ? status : undefined);
    sendHtml(res, 200, page(status && STATUSES.includes(status) ? `Races: ${STATUS_NAME[status]}` : 'Races', `${notice(url)}
<p>${STATUSES.map((s) => `<a href="/admin?status=${s}">${STATUS_NAME[s]}</a>`).join(' · ')} · <a href="/admin">All</a></p>
${races.length ? `<table><thead><tr><th>Address</th><th>Name</th><th>Date</th><th>Status</th><th>Racers</th><th>Owners</th><th>Asked by</th></tr></thead>
<tbody>${races.map(raceRow).join('')}</tbody></table>` : '<p>No races.</p>'}`));
    return true;
  }

  if (path === '/admin/log' && method === 'GET') {
    sendHtml(res, 200, page('Admin log', logTable(await admin.logEntries(undefined, 500), true)));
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
        sendHtml(res, 404, page('No such race', `<p>There's no race at /${e(slug)}/.</p>`));
        return true;
      }
      sendHtml(res, 200, page(race.name || slug, notice(url) + racePage(race, await admin.logEntries(race.id), siteOrigin(req))));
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
          sendHtml(res, 404, page('Not Found', '<p>There is no such page.</p>'));
          return true;
      }
      if (refused) back(res, refused === 'missing' ? '/admin' : here, refused, true);
      else back(res, here, done);
      return true;
    }
  }

  sendHtml(res, 404, page('Not Found', '<p>There is no such page.</p>'));
  return true;
}
