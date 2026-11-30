// The hosted version's account pages, at the top of the site (outside any
// race): /account and what it posts to.
//
//   GET  /account                    signed in: who, your races, sign out; else the sign-in form
//   POST /account/link               emails a sign-in link (email, next)
//   GET  /account/signin?token=…     "Sign in as …" with a button (a mail scanner opening the link doesn't sign in)
//   POST /account/signin             uses the link: signs this browser in, then goes on to next
//   GET  /account/google?next=…      to Google; /account/google/callback comes back
//   POST /account/signout            this browser; POST /account/signout-all every browser
//   GET  /account/invite?token=…     an invite to a role at a race, with a button to accept
//   POST /account/invite             accepts it: signed in, for this account; else signs in as the invited email
//   GET  /account/new-race           the form to ask for a race; POST makes it, pending, and goes to it

import type { IncomingMessage, ServerResponse } from 'node:http';
import { ACCOUNT_COOKIE, ACCOUNT_IDLE_MS, type Account, type Accounts, isEmail, ROLE_NAME, safeNext } from '../accounts/accounts.ts';
import { timeZoneNames } from './race-context.ts';
import { checkRequest, RaceRequests, type RaceRequest, REFUSALS } from '../accounts/race-requests.ts';
import { authorizationUrl, googleConfig, identityFromCode, newState } from '../accounts/google.ts';
import { isSiteAdmin } from '../accounts/site-admin.ts';
import { cookieValue } from '../session/node-sessions.ts';
import { renderSiteShell } from '../ui/site-shell.ts';
import { escapeHtml } from './html.ts';
import { clientIp, rateLimiter, sendRateLimited } from './rate-limit.ts';
import { BodyTooLargeError, sendHtml } from './router.ts';

const GOOGLE_COOKIE = 'derbynext_google';

/** This site's address, as browsers reach it: DERBYNEXT_PUBLIC_URL, or the Host the request came to. */
export function siteOrigin(req: IncomingMessage): string {
  const configured = process.env.DERBYNEXT_PUBLIC_URL;
  if (configured) return configured.replace(/\/+$/, '');
  return `http://${req.headers.host ?? 'localhost'}`;
}

const secure = (req: IncomingMessage) => siteOrigin(req).startsWith('https:') ? '; Secure' : '';

export function accountCookie(req: IncomingMessage, token: string): string {
  return `${ACCOUNT_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ACCOUNT_IDLE_MS / 1000)}${secure(req)}`;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16_384) throw new BodyTooLargeError();
  }
  return new URLSearchParams(body);
}

function page(title: string, body: string, account?: Account | null): string {
  const headerLinks: { label: string; href: string }[] = [{ label: 'Privacy', href: '/privacy' }];
  if (account && isSiteAdmin(account)) headerLinks.push({ label: 'Site Admin', href: '/admin' });
  if (account) headerLinks.push({ label: 'Your account', href: '/account' });
  return renderSiteShell({
    title,
    subtitle: 'Account',
    narrow: true,
    headerLinks,
  }, `<div class="dn-page-head"><h1>${escapeHtml(title)}</h1></div>${body}`);
}

function redirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  res.writeHead(303, { location, 'set-cookie': cookies, 'cache-control': 'no-store' });
  res.end();
}

/** What a new race needs from the server: its own settings (its folders, made now), or why it can't have them. */
export type NewRaceSettings = (slug: string) => Promise<[string, string][] | { message: string }>;

/** The time zone a request starts at, before the browser says its own: the server's. */
const DEFAULT_ZONE = process.env.DERBYNEXT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;

const STATUS_NOTE = { pending: ' (waiting for approval)', approved: '', declined: ' (not approved)', closed: ' (closed by the site\'s organizer)' } as const;

function newRaceForm(r: Partial<RaceRequest>, problem = ''): string {
  const v = (x: unknown) => escapeHtml(x === undefined || x === null ? '' : String(x));
  return `<div class="dn-stack">
${problem ? `<div class="dn-alert err" role="alert"><strong>${escapeHtml(problem)}</strong></div>` : ''}
<div class="dn-card">
  <p class="dn-muted" style="margin:0 0 16px">Tell us about your race. The site's organizer approves each race, usually within a day; until then you and the people you invite can plan it, but families can't sign up and nobody else can see it.</p>
  <form method="post" action="/account/new-race" class="dn-stack">
    <label class="dn-field"><span>Race name</span><input class="dn-input" name="name" required maxlength="120" value="${v(r.name)}" placeholder="Pack 153 Pinewood Derby 2027"></label>
    <label class="dn-field"><span>Club</span><input class="dn-input" name="club" maxlength="120" value="${v(r.club)}" placeholder="Cub Scout Pack 153, Springfield"></label>
    <div class="dn-form-row">
      <label class="dn-field"><span>Race date</span><input class="dn-input" type="date" name="date" required value="${v(r.date)}"></label>
      <label class="dn-field"><span>Racers you expect</span><input class="dn-input" type="number" name="racers" min="1" max="1000" value="${v(r.expectedRacers)}" placeholder="60"></label>
    </div>
    <label class="dn-field"><span>Address</span>
      <div class="dn-slug-wrap"><span class="dn-slug-prefix">/</span><input class="dn-input" name="slug" required pattern="[a-z0-9][a-z0-9-]{1,38}[a-z0-9]" maxlength="40" value="${v(r.slug)}" placeholder="pack153-2027"></div>
      <small>Lower-case letters, digits and dashes. Families will open this address.</small>
    </label>
    <label class="dn-field"><span>Time zone</span>
      <select class="dn-select" name="time_zone" id="dn-time-zone" required>${timeZoneNames().map((z) =>
        `<option value="${escapeHtml(z)}"${z === (r.timeZone || DEFAULT_ZONE) ? ' selected' : ''}>${escapeHtml(z.replace(/_/g, ' '))}</option>`).join('')}</select>
      <small>Check-in times, the race log and heat times are in this time zone.</small>
    </label>
    <label class="dn-field"><span>A note for the site's organizer (who you are, anything we should know)</span>
      <textarea class="dn-textarea" name="note" rows="3" maxlength="1000">${v(r.note)}</textarea>
    </label>
    <div class="dn-row">
      <button class="dn-btn dn-btn-primary" type="submit">Ask for this race</button>
      <a class="dn-btn" href="/account">Cancel</a>
    </div>
  </form>
</div>
</div>
${r.timeZone ? '' : `<script>(function () {
  // This browser's time zone, if the list has it
  try {
    var zone = Intl.DateTimeFormat().resolvedOptions().timeZone, pick = document.getElementById('dn-time-zone');
    for (var i = 0; i < pick.options.length; i++) if (pick.options[i].value === zone) pick.value = zone;
  } catch (e) {}
})();</script>`}`;
}

/** Handles /account…; false if the address isn't one of these. */
export async function accountRoutes(req: IncomingMessage, res: ServerResponse, accounts: Accounts, newRaceSettings?: NewRaceSettings): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://derbynext.invalid');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path !== '/account' && !path.startsWith('/account/')) return false;
  const method = req.method ?? 'GET';
  const token = cookieValue(req.headers.cookie, ACCOUNT_COOKIE);
  const google = googleConfig();

  if (path === '/account' && method === 'GET') {
    const account = await accounts.sessionAccount(token);
    const next = safeNext(url.searchParams.get('next'));
    if (!account) {
      sendHtml(res, 200, page('Sign in', `<div class="dn-card">
  <p class="dn-muted" style="margin:0 0 16px">Sign in to run a race, or to help run one.</p>
  <form method="post" action="/account/link" class="dn-stack-sm">
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <label class="dn-field"><span>Email</span><input class="dn-input" type="email" name="email" required autocomplete="email" placeholder="you@example.com"></label>
    <button class="dn-btn dn-btn-primary" type="submit" style="width:100%">Email me a sign-in link</button>
  </form>
  ${google ? `<div class="dn-divider">or</div>
  <a class="dn-btn" href="/account/google?next=${encodeURIComponent(next)}" style="width:100%">Sign in with Google</a>` : ''}
</div>`));
      return true;
    }
    if (next !== '/account') {
      redirect(res, next);
      return true;
    }
    const races = await accounts.racesOf(account);
    const roleName = { owner: 'Owner', coordinator: 'Coordinator', crew: 'Crew' } as const;
    sendHtml(res, 200, page('Your account', `<div class="dn-stack">
  <div class="dn-card">
    <p style="margin:0">Signed in as <strong>${escapeHtml(account.name || account.email)}</strong>${account.name ? ` <span class="dn-muted">(${escapeHtml(account.email)})</span>` : ''}.</p>
  </div>
  <div class="dn-card">
    <div class="dn-row" style="justify-content:space-between;margin-bottom:12px">
      <h2 style="margin:0">Your races</h2>
      <a class="dn-btn dn-btn-primary dn-btn-sm" href="/account/new-race">Ask for a new race</a>
    </div>
    ${races.length ? `<div style="margin:0 -16px -16px;border-top:1px solid var(--dn-border)">${races.map((r) => `<div class="dn-racer-row">
      <span><a class="dn-link" href="/${escapeHtml(r.slug)}/">${escapeHtml(r.slug)}</a> — ${roleName[r.role]}${STATUS_NOTE[r.status]}</span>
      <a class="dn-btn dn-btn-sm" href="/${escapeHtml(r.slug)}/">Open</a>
    </div>`).join('')}</div>`
      : '<p class="dn-muted" style="margin:0">You have no role at a race yet. A race\'s organizer can invite you, or you can ask for a new race.</p>'}
  </div>
  <div class="dn-card">
    <h2>Sign out</h2>
    <div class="dn-row">
      <form method="post" action="/account/signout"><button class="dn-btn" type="submit">Sign out</button></form>
      <form method="post" action="/account/signout-all"><button class="dn-btn" type="submit">Sign out on every device</button></form>
    </div>
  </div>
</div>`, account));
    return true;
  }

  if (path === '/account/link' && method === 'POST') {
    const ipLimit = rateLimiter.allow('account-link-ip', clientIp(req), 60, 15 * 60_000);
    if (!ipLimit.ok) { sendRateLimited(res, ipLimit.retryAfterSec); return true; }
    const form = await readForm(req);
    const email = (form.get('email') ?? '').trim();
    if (!isEmail(email)) {
      sendHtml(res, 400, page('Sign in', '<div class="dn-alert err" role="alert">That doesn\'t look like an email address. <a class="dn-link" href="/account">Try again</a>.</div>'));
      return true;
    }
    const emailLimit = rateLimiter.allow('account-link-email', email.toLowerCase(), 10, 15 * 60_000);
    if (!emailLimit.ok) { sendRateLimited(res, emailLimit.retryAfterSec); return true; }
    try {
      await accounts.sendSignInLink(email, siteOrigin(req), form.get('next') ?? '');
    } catch {
      sendHtml(res, 503, page('Sign in', '<div class="dn-alert err" role="alert">Couldn\'t send the sign-in email right now. Please wait a moment and <a class="dn-link" href="/account">try again</a>.</div>'));
      return true;
    }
    sendHtml(res, 200, page('Check your email', `<div class="dn-card"><p style="margin:0">If <strong>${escapeHtml(email)}</strong> can receive email, a sign-in link is on its way. It works once, for 15 minutes.</p></div>`));
    return true;
  }

  if (path === '/account/signin' && method === 'GET') {
    const linkToken = url.searchParams.get('token') ?? '';
    const link = await accounts.peekSignInLink(linkToken);
    if (!link) {
      sendHtml(res, 410, page('Sign in', '<div class="dn-alert err">This sign-in link has been used or has expired. <a class="dn-link" href="/account">Ask for a new one</a>.</div>'));
      return true;
    }
    sendHtml(res, 200, page('Sign in', `<div class="dn-card">
  <form method="post" action="/account/signin" class="dn-stack-sm">
    <input type="hidden" name="token" value="${escapeHtml(linkToken)}">
    <p style="margin:0">Sign in as <strong>${escapeHtml(link.email)}</strong>?</p>
    <div><button class="dn-btn dn-btn-primary" type="submit">Sign in</button></div>
  </form>
</div>`));
    return true;
  }

  if (path === '/account/signin' && method === 'POST') {
    const used = await accounts.useSignInLink((await readForm(req)).get('token') ?? '');
    if (!used) {
      sendHtml(res, 410, page('Sign in', '<div class="dn-alert err">This sign-in link has been used or has expired. <a class="dn-link" href="/account">Ask for a new one</a>.</div>'));
      return true;
    }
    redirect(res, used.next, [accountCookie(req, await accounts.startSession(used.account))]);
    return true;
  }

  if (path === '/account/google' && method === 'GET') {
    if (!google) {
      sendHtml(res, 404, page('Sign in', '<div class="dn-card"><p style="margin:0">Signing in with Google isn\'t set up here.</p></div>'));
      return true;
    }
    const state = newState();
    const nonce = newState();
    const next = safeNext(url.searchParams.get('next'));
    const remember = `${GOOGLE_COOKIE}=${state}.${nonce}.${Buffer.from(next).toString('base64url')}; Path=/account/google; HttpOnly; SameSite=Lax; Max-Age=600${secure(req)}`;
    res.writeHead(302, { location: authorizationUrl(google, `${siteOrigin(req)}/account/google/callback`, state, nonce), 'set-cookie': remember });
    res.end();
    return true;
  }

  if (path === '/account/google/callback' && method === 'GET') {
    const cbLimit = rateLimiter.allow('google-cb', clientIp(req), 30, 15 * 60_000);
    if (!cbLimit.ok) { sendRateLimited(res, cbLimit.retryAfterSec); return true; }
    const [state, nonce, next64] = (cookieValue(req.headers.cookie, GOOGLE_COOKIE) ?? '').split('.');
    const forget = `${GOOGLE_COOKIE}=; Path=/account/google; HttpOnly; SameSite=Lax; Max-Age=0${secure(req)}`;
    const code = url.searchParams.get('code');
    if (!google || !state || !nonce || url.searchParams.get('state') !== state || !code) {
      res.writeHead(400, { 'set-cookie': forget, 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Sign in', '<div class="dn-alert err">That sign-in didn\'t come back as expected. <a class="dn-link" href="/account">Try again</a>.</div>'));
      return true;
    }
    try {
      const who = await identityFromCode(google, code, `${siteOrigin(req)}/account/google/callback`, nonce);
      const account = await accounts.googleSignIn(who.sub, who.email, who.name);
      redirect(res, safeNext(Buffer.from(next64 ?? '', 'base64url').toString('utf8')), [forget, accountCookie(req, await accounts.startSession(account))]);
    } catch (err) {
      res.writeHead(400, { 'set-cookie': forget, 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Sign in', `<div class="dn-alert err">Google sign-in failed: ${escapeHtml((err as Error).message)}. <a class="dn-link" href="/account">Try again</a>.</div>`));
    }
    return true;
  }

  if (path === '/account/new-race' && (method === 'GET' || method === 'POST')) {
    const account = await accounts.sessionAccount(token);
    if (!account) {
      redirect(res, `/account?next=${encodeURIComponent('/account/new-race')}`);
      return true;
    }
    const requests = new RaceRequests(accounts);
    const waiting = await requests.pendingOf(account);
    if (method === 'GET') {
      sendHtml(res, 200, page('Ask for a race', waiting
        ? `<div class="dn-card"><p style="margin:0">${REFUSALS.pending} <a class="dn-link" href="/${escapeHtml(waiting)}/">Your race waiting for approval</a>.</p></div>`
        : newRaceForm({}), account));
      return true;
    }
    const reqLimit = rateLimiter.allow('new-race', String(account.id), 30, 60 * 60_000);
    if (!reqLimit.ok) { sendRateLimited(res, reqLimit.retryAfterSec); return true; }
    const form = await readForm(req);
    const racers = (form.get('racers') ?? '').trim();
    const request: RaceRequest = {
      slug: (form.get('slug') ?? '').trim().toLowerCase(), name: (form.get('name') ?? '').trim(), club: (form.get('club') ?? '').trim().slice(0, 120),
      date: (form.get('date') ?? '').trim(), timeZone: (form.get('time_zone') ?? '').trim(), expectedRacers: racers === '' ? null : Number(racers), note: (form.get('note') ?? '').trim().slice(0, 1000),
    };
    const refuse = (message: string) => sendHtml(res, 400, page('Ask for a race', newRaceForm(request, message), account));
    const wrong = checkRequest(request);
    if (wrong) return refuse(REFUSALS[wrong]), true;
    if (!newRaceSettings) return refuse('Races can\'t be made here.'), true;
    const settings = await newRaceSettings(request.slug);
    if (!Array.isArray(settings)) return refuse(settings.message), true;
    const made = await requests.request(account, request, settings, siteOrigin(req));
    if ('refused' in made) return refuse(REFUSALS[made.refused]), true;
    redirect(res, `/${made.slug}/`);
    return true;
  }

  if (path === '/account/invite' && method === 'GET') {
    const inviteToken = url.searchParams.get('token') ?? '';
    const invite = await accounts.peekInvite(inviteToken);
    if (!invite) {
      sendHtml(res, 410, page('Invite', '<div class="dn-alert err">This invite has been used or has expired. Ask the race\'s organizer to send a new one.</div>'));
      return true;
    }
    const account = await accounts.sessionAccount(token);
    const needsSignIn = !account && typeof accounts.hasOtherRaces === 'function' && await accounts.hasOtherRaces(invite.email, invite.raceId);
    const here = `/account/invite?token=${encodeURIComponent(inviteToken)}`;
    const what = `<p style="margin:0 0 16px">${escapeHtml(invite.invitedBy || 'The organizer')} invited you to be <strong>${ROLE_NAME[invite.role]}</strong> at the race <strong>${escapeHtml(invite.slug)}</strong>.</p>`;
    if (needsSignIn) {
      sendHtml(res, 200, page('Invite', `<div class="dn-card">
  ${what}
  <p class="dn-muted" style="margin:0 0 16px">Sign in as <strong>${escapeHtml(invite.email)}</strong> first to accept this invite on your existing account.</p>
  <a class="dn-btn dn-btn-primary" href="/account?next=${encodeURIComponent(here)}">Sign in as ${escapeHtml(invite.email)}</a>
</div>`));
      return true;
    }
    sendHtml(res, 200, page('Invite', `<div class="dn-card">
  ${what}
  <form method="post" action="/account/invite">
    <input type="hidden" name="token" value="${escapeHtml(inviteToken)}">
    <button class="dn-btn dn-btn-primary" type="submit">${account ? `Accept as ${escapeHtml(account.email)}` : `Accept and sign in as ${escapeHtml(invite.email)}`}</button>
  </form>
  ${account
      ? `<form method="post" action="/account/signout" style="margin-top:14px"><p class="dn-muted" style="margin:0">Not you? <button class="dn-btn dn-btn-sm" type="submit">Sign out</button>, then open the invite again.</p></form>`
      : `<p style="margin:14px 0 0"><a class="dn-link" href="/account?next=${encodeURIComponent(here)}">Sign in with another email or with Google instead</a></p>`}
</div>`, account));
    return true;
  }

  if (path === '/account/invite' && method === 'POST') {
    const inviteToken = (await readForm(req)).get('token') ?? '';
    const invite = await accounts.peekInvite(inviteToken);
    const signedIn = await accounts.sessionAccount(token);
    if (!signedIn && invite && typeof accounts.hasOtherRaces === 'function' && await accounts.hasOtherRaces(invite.email, invite.raceId)) {
      redirect(res, `/account?next=${encodeURIComponent(`/account/invite?token=${encodeURIComponent(inviteToken)}`)}`);
      return true;
    }
    // Not signed in (and not an existing multi-race account): the invite came to this email, so it signs in as that address
    const account = signedIn ?? (invite ? await accounts.findOrCreate(invite.email) : null);
    const accepted = account ? await accounts.acceptInvite(inviteToken, account) : null;
    if (!account || !accepted) {
      sendHtml(res, 410, page('Invite', '<div class="dn-alert err">This invite has been used or has expired. Ask the race\'s organizer to send a new one.</div>'));
      return true;
    }
    redirect(res, `/${accepted.slug}/`, signedIn ? [] : [accountCookie(req, await accounts.startSession(account))]);
    return true;
  }

  if ((path === '/account/signout' || path === '/account/signout-all') && method === 'POST') {
    const account = await accounts.sessionAccount(token);
    if (account && path === '/account/signout-all') await accounts.endAllSessions(account);
    else if (token) await accounts.endSession(token);
    redirect(res, '/account', [`${ACCOUNT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure(req)}`]);
    return true;
  }

  sendHtml(res, 404, page('Not Found', '<div class="dn-card"><p style="margin:0">There is no such page.</p></div>'));
  return true;
}
