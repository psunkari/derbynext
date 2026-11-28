// Modern DerbyNext HTML shell: responsive navigation sidebar, header with
// live SSE/timer status pills, and role-aware hub grouping.

import { basePath, currentRace } from '../http/race-context.ts';
import { html, trusted } from '../http/html.ts';
import type { Html } from '../http/html.ts';
import type { PageContext } from '../pages/pages.ts';
import { Permission } from '../session/permissions.ts';

const RACE_ROLE_LABEL = { owner: 'Owner', coordinator: 'Coordinator', crew: 'Crew' } as const;
const DEVICE_LABEL = { display: 'Display', timer: 'Timer', photo: 'Photo station' } as const;

const ANYONE = -1;
const STAFF_PERMS =
  Permission.SetUp |
  Permission.ControlRace |
  Permission.CheckInRacers |
  Permission.PresentAwards |
  Permission.EditAwards |
  Permission.Judging |
  Permission.AssignRacerImage;

export interface NavItem {
  id: string;
  label: string;
  desc: string;
  href: string;
  permission: number;
  /** Only at a hosted race. */
  hosted?: boolean;
  /** Only at a local/desktop race. */
  localOnly?: boolean;
  /** At a hosted race, called this instead. */
  hostedLabel?: string;
}

export interface NavGroup {
  phase: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    phase: 'Prepare',
    items: [
      { id: 'home', label: 'Home', desc: 'Readiness & 6-step checklist', href: './', permission: STAFF_PERMS },
      { id: 'plan', label: 'Plan the Race', desc: 'Club, groups, lanes & trophies', href: 'plan', permission: Permission.SetUp },
      { id: 'checkin', label: 'Check-In', desc: 'Roster, family sign-up & check-in', href: 'checkin', permission: Permission.CheckInRacers },
      { id: 'photos', label: 'Photos', desc: 'Racer and car photos', href: 'photos', permission: Permission.AssignRacerImage },
      { id: 'timer-test', label: 'Timer', desc: 'USB, browser & simulated timer', href: 'timer-test', permission: Permission.ControlRace },
    ],
  },
  {
    phase: 'Race & Awards',
    items: [
      { id: 'coordinator', label: 'Race Console', desc: 'Run heats & autopilot', href: 'coordinator', permission: Permission.ControlRace },
      { id: 'kiosk-dashboard', label: 'Screens', desc: 'TVs, projectors & scenes', href: 'kiosk-dashboard', permission: Permission.PresentAwards },
      { id: 'awards', label: 'Awards', desc: 'Set up, judge, vote & present', href: 'awards', permission: Permission.PresentAwards | Permission.EditAwards | Permission.Judging },
      { id: 'standings', label: 'Results', desc: 'Standings, export & print', href: 'standings', permission: Permission.ViewRaceResults },
    ],
  },
  {
    phase: 'Manage',
    items: [
      { id: 'people', label: 'People & Devices', desc: 'Volunteers & paired stations', href: 'people', permission: Permission.SetUp, hosted: true },
      { id: 'access', label: 'Team & Access', desc: 'Wi-Fi QR codes & passwords', href: 'access', permission: Permission.SetUp, localOnly: true },
      { id: 'setup', label: 'Race Files', hostedLabel: 'Backups', desc: 'Switch races, .zip & copy setup', href: 'setup', permission: Permission.SetUp },
      { id: 'settings', label: 'Settings', desc: 'Advanced track & scoring rules', href: 'settings', permission: Permission.SetUp },
    ],
  },
];

export const SECONDARY_NAV_ITEMS: NavItem[] = [
  { id: 'ondeck', label: 'Up Next', desc: 'Who races soon', href: 'ondeck', permission: ANYONE },
  { id: 'racer-results', label: 'Racer Times', desc: 'Every heat, racer by racer', href: 'racer-results', permission: Permission.ViewRaceResults },
  { id: 'vote', label: 'Vote', desc: 'Audience award ballot', href: 'vote', permission: ANYONE },
  { id: 'print', label: 'Printing', desc: 'Car tags & certificates', href: 'print', permission: Permission.AssignRacerImage },
  { id: 'export', label: 'Download Results', desc: 'Excel, PDF, CSV & .zip', href: 'export', permission: Permission.ViewRaceResults },
  { id: 'history', label: 'Race Log', desc: 'Events & lane fairness', href: 'history', permission: Permission.CheckInRacers },
  { id: 'replay', label: 'Instant Replay', desc: 'Record & replay heats', href: 'replay', permission: Permission.ControlRace },
  { id: 'about', label: 'About', desc: 'Server & venue URLs', href: 'about', permission: ANYONE },
];

function filterItems(items: NavItem[], perms: number, isHosted: boolean): NavItem[] {
  const may = (p: number) => p === ANYONE || (perms & p) !== 0;
  return items
    .filter((item) => {
      if (item.hosted && !isHosted) return false;
      if (item.localOnly && isHosted) return false;
      const reqPerm = isHosted && item.id === 'export' ? Permission.CheckInRacers
        : isHosted && item.id === 'ondeck' ? Permission.ViewRaceResults
        : item.permission;
      return may(reqPerm);
    })
    .map((item) => (item.hostedLabel && isHosted ? { ...item, label: item.hostedLabel } : item));
}

export function visibleNavGroups(ctx: PageContext): NavGroup[] {
  const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
  const isHosted = currentRace() !== undefined;
  const isStaff = (perms & STAFF_PERMS) !== 0;
  if (!isStaff) {
    const guestItems = filterItems([
      { id: 'home', label: 'Home', desc: 'Race home', href: './', permission: ANYONE },
      { id: 'standings', label: 'Results', desc: 'Who placed where', href: 'standings', permission: Permission.ViewRaceResults },
      { id: 'ondeck', label: 'Up Next', desc: 'Who races soon', href: 'ondeck', permission: ANYONE },
      { id: 'racer-results', label: 'Racer Times', desc: 'Every heat, racer by racer', href: 'racer-results', permission: Permission.ViewRaceResults },
      { id: 'vote', label: 'Vote', desc: 'The award ballot', href: 'vote', permission: ANYONE },
      { id: 'about', label: 'About', desc: 'Server & URLs', href: 'about', permission: ANYONE },
    ], perms, isHosted);
    return guestItems.length ? [{ phase: 'Race', items: guestItems }] : [];
  }
  return NAV_GROUPS.map((g) => ({
    phase: g.phase,
    items: filterItems(g.items, perms, isHosted),
  })).filter((g) => g.items.length > 0);
}

export function visibleMoreNavItems(ctx: PageContext): NavItem[] {
  const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
  if ((perms & STAFF_PERMS) === 0) return [];
  return filterItems(SECONDARY_NAV_ITEMS, perms, currentRace() !== undefined);
}

export interface ShellOptions {
  title: string;
  activeNav?: string;
  subtitle?: string;
  dark?: boolean;
  kioskOnly?: boolean;
}

const THEME_SCRIPT = `<script>(function () {
  var pref = 'auto';
  try { pref = localStorage.getItem('dn-theme') || 'auto'; } catch (e) {}
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme-follows', '');
})();</script>`;

export function renderShell(ctx: PageContext, opts: ShellOptions, body: Html): Html {
  const groups = opts.kioskOnly ? [] : visibleNavGroups(ctx);
  const moreItems = opts.kioskOnly ? [] : visibleMoreNavItems(ctx);
  const moreActive = moreItems.some((item) => item.id === opts.activeNav);
  const roleLabel = ctx.session.role || 'Guest';
  const account = ctx.session.account;
  const practicing = ctx.settings.string('derbynext-practice', '') === 'on';
  const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
  const may = (p: number) => (perms & p) !== 0;

  return html`<!DOCTYPE html>
<html lang="en"${opts.dark ? trusted(' data-theme="dark"') : ''}>
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>${opts.title} — DerbyNext</title>
<base href="${basePath()}"/>
<link rel="icon" href="/favicon.ico" sizes="any"/>
<link rel="icon" href="/img/derbynext-logo.svg" type="image/svg+xml"/>
<link rel="apple-touch-icon" href="/img/apple-touch-icon.png"/>
<link rel="stylesheet" type="text/css" href="/css/derbynext.css"/>
${opts.dark ? '' : trusted(THEME_SCRIPT)}
<script type="module" src="/assets/derbynext.js"></script>
</head>
<body>
${opts.kioskOnly ? body : html`<div class="dn-app">
  <header class="dn-header">
    <div class="dn-brand">
      <button id="dn-menu-btn" class="dn-menu-btn" type="button" aria-label="Toggle navigation">☰</button>
      <a href="./" class="dn-brand">
        <img class="dn-logo" src="/img/derbynext-logo.svg" alt="" width="32" height="32"/>
        <div>
          <div class="dn-brand-title">DerbyNext</div>
          <div class="dn-brand-sub">${opts.subtitle ?? ctx.settings.string('derbynext-event', 'Pinewood Derby')}</div>
        </div>
      </a>
    </div>
    <div class="dn-pills">
      ${opts.dark ? '' : html`<button id="dn-theme-btn" class="dn-theme-btn" type="button" aria-label="Light or dark"></button>`}
      <span id="dn-sse-pill" class="dn-pill"><span class="dn-dot"></span><span>Connecting</span></span>
      ${may(Permission.ControlRace)
        ? html`<a id="dn-timer-pill" href="timer-test" class="dn-pill" style="text-decoration:none;color:inherit;"><span class="dn-dot"></span><span>Timer</span></a>`
        : html`<span id="dn-timer-pill" class="dn-pill"><span class="dn-dot"></span><span>Timer</span></span>`}
    </div>
  </header>
  <div class="dn-body">
    <aside id="dn-sidebar" class="dn-sidebar">
      <nav>
        ${groups.map((g) => html`<div class="dn-nav-group">
          <div class="dn-nav-label">${g.phase}</div>
          ${g.items.map((item) => html`<a href="${item.href}" class="dn-nav-link${item.id === opts.activeNav ? ' active' : ''}">${item.label}</a>`)}
        </div>`)}
        ${moreItems.length ? html`<details class="dn-nav-group"${moreActive ? trusted(' open') : ''}>
          <summary class="dn-nav-label" style="cursor:pointer;user-select:none;">More views &amp; tools</summary>
          ${moreItems.map((item) => html`<a href="${item.href}" class="dn-nav-link${item.id === opts.activeNav ? ' active' : ''}">${item.label}</a>`)}
        </details>` : ''}
      </nav>
      <div class="dn-sidebar-footer">
        ${ctx.session.device && !account ? html`<span>${DEVICE_LABEL[ctx.session.device.kind]}: ${ctx.session.device.name}</span>
          <a href="pair" style="color:var(--dn-link)">Paired device</a>`
        : account ? html`<span>${account.name || account.email}${account.raceRole ? html` · ${RACE_ROLE_LABEL[account.raceRole]}` : ''}</span>
          <a href="/account" style="color:var(--dn-link)">Your account</a>`
        : html`<span>${roleLabel}</span>
        ${ctx.session.role
          ? html`<a href="login?logout=1" style="color:var(--dn-link)">Log out</a>`
          : html`<a href="login" style="color:var(--dn-link)">Log in</a>`}`}
      </div>
    </aside>
    <main class="dn-main">${account?.helping ? html`<div class="dn-practice-banner" role="status">
      <strong>Site admin, helping as Owner.</strong> <span>You (${account.email}) are here as this race's Owner for a while; its Owners see this in their admin log.</span>
      <form method="post" action="help/end" style="display:inline"><button class="dn-btn dn-btn-sm" type="submit">Done helping</button></form>
    </div>` : ''}${currentRace()?.status === 'pending' ? html`<div class="dn-practice-banner" role="status">
      <strong>Waiting for approval.</strong> <span>Only your team can see this race for now: family sign-up and the public pages open once the site's organizer approves it.</span>
    </div>` : currentRace()?.status === 'closed' ? html`<div class="dn-practice-banner" role="status">
      <strong>Closed.</strong> <span>The site's organizer closed this race: only your team can see it.</span>
    </div>` : currentRace()?.status === 'declined' ? html`<div class="dn-practice-banner" role="status">
      <strong>Not approved.</strong> <span>This race wasn't approved: only your team can see it.</span>
    </div>` : ''}${account && !account.raceRole ? html`<div class="dn-practice-banner" role="status">
      <span>You're signed in as ${account.email}, but you have no role at this race: ask its organizer to invite you.</span>
    </div>` : ''}${practicing ? html`<div class="dn-practice-banner" role="status">
      <strong>Practice derby.</strong> <span>Pretend racers and a pretend timer; nothing here is kept.</span>
      ${may(Permission.SetUp) ? html`<a class="dn-btn dn-btn-sm" href="practice">End practice</a>` : ''}
    </div>` : ''}${body}</main>
  </div>
</div>`}
<div id="dn-toasts" class="dn-toast-box"></div>
</body>
</html>
`;
}
