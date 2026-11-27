// Modern DerbyNext HTML shell: responsive navigation sidebar, header with
// live SSE/timer status pills, and role-aware phase grouping.

import { basePath, currentRace } from '../http/race-context.ts';
import { html, trusted } from '../http/html.ts';
import type { Html } from '../http/html.ts';
import { Permission } from '../session/permissions.ts';

const RACE_ROLE_LABEL = { owner: 'Owner', coordinator: 'Coordinator', crew: 'Crew' } as const;
const DEVICE_LABEL = { display: 'Display', timer: 'Timer', photo: 'Photo station' } as const;
import type { PageContext } from '../pages/pages.ts';

const ANYONE = -1;

export interface NavItem {
  id: string;
  label: string;
  desc: string;
  href: string;
  permission: number;
  /** Only at a hosted race. */
  hosted?: boolean;
  /** At a hosted race, called this instead. */
  hostedLabel?: string;
}

export interface NavGroup {
  phase: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    phase: 'Before Race',
    items: [
      { id: 'plan', label: 'Plan the Race', desc: 'Club, groups, lanes & timer', href: 'plan', permission: Permission.SetUp },
      { id: 'racing-groups', label: 'Groups', desc: 'Groups, order & trophies', href: 'racing-groups', permission: Permission.SetUp },
      { id: 'checkin', label: 'Check-In', desc: 'Check in cars', href: 'checkin', permission: Permission.CheckInRacers },
      { id: 'photos', label: 'Photos', desc: 'Racer and car photos', href: 'photos', permission: Permission.AssignRacerImage },
      { id: 'awards-editor', label: 'Set Up Awards', desc: 'Design & other awards', href: 'awards-editor', permission: Permission.EditAwards },
    ],
  },
  {
    phase: 'During Race',
    items: [
      { id: 'coordinator', label: 'Race Console', desc: 'Run heats & the timer', href: 'coordinator', permission: Permission.ControlRace },
      { id: 'playlist', label: 'Racing Order', desc: 'Which group races when', href: 'playlist', permission: Permission.SetUp },
      { id: 'kiosk-dashboard', label: 'Screens', desc: 'TVs, projectors & tablets', href: 'kiosk-dashboard', permission: Permission.PresentAwards },
      { id: 'judging', label: 'Judging', desc: 'Design awards', href: 'judging', permission: Permission.Judging },
      { id: 'vote', label: 'Vote', desc: 'The award ballot', href: 'vote', permission: ANYONE },
      { id: 'ondeck', label: 'Up Next', desc: 'Who races soon', href: 'ondeck', permission: ANYONE },
      { id: 'racer-results', label: 'Racer Times', desc: 'Every heat, racer by racer', href: 'racer-results', permission: Permission.ViewRaceResults },
    ],
  },
  {
    phase: 'After Race',
    items: [
      { id: 'awards-presentation', label: 'Present Awards', desc: 'Reveal winners', href: 'awards', permission: Permission.PresentAwards },
      { id: 'standings', label: 'Results', desc: 'Who placed where', href: 'standings', permission: Permission.ViewRaceResults },
      { id: 'export', label: 'Download Results', desc: 'Excel, CSV & backup', href: 'export', permission: Permission.ViewRaceResults },
      { id: 'history', label: 'Race Log', desc: 'What happened & lane fairness', href: 'history', permission: Permission.CheckInRacers },
    ],
  },
  {
    phase: 'Tools',
    items: [
      { id: 'timer-test', label: 'Timer Test', desc: 'Test heats & timer log', href: 'timer-test', permission: Permission.ControlRace },
      { id: 'timer', label: 'Browser Timer', desc: 'Timer over USB here', href: 'timer', permission: Permission.SetUp | Permission.TimerMessage },
      { id: 'replay', label: 'Instant Replay', desc: 'Record & replay heats', href: 'replay', permission: Permission.ControlRace },
      { id: 'print', label: 'Printing', desc: 'Car tags & certificates', href: 'print', permission: Permission.AssignRacerImage },
      { id: 'setup', label: 'Race Files', hostedLabel: 'Backups', desc: 'New race, backups & last year', href: 'setup', permission: Permission.SetUp },
      { id: 'settings', label: 'Settings', desc: 'Every setting', href: 'settings', permission: Permission.SetUp },
      { id: 'people', label: 'People', desc: 'Who helps run the race', href: 'people', permission: Permission.SetUp, hosted: true },
      { id: 'devices', label: 'Devices', desc: 'Screens, timer & photo stations', href: 'devices', permission: Permission.SetUp, hosted: true },
      { id: 'about', label: 'About', desc: 'Server & URLs', href: 'about', permission: ANYONE },
    ],
  },
];

export function visibleNavGroups(ctx: PageContext): NavGroup[] {
  const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
  const isHosted = currentRace() !== undefined;
  const may = (p: number) => p === ANYONE || (perms & p) !== 0;
  return NAV_GROUPS.map((g) => ({
    phase: g.phase,
    items: g.items.filter((item) => {
      const reqPerm = isHosted && item.id === 'export' ? Permission.CheckInRacers
        : isHosted && item.id === 'ondeck' ? Permission.ViewRaceResults
        : item.permission;
      return may(reqPerm) && (!item.hosted || isHosted);
    }).map((item) => (item.hostedLabel && isHosted ? { ...item, label: item.hostedLabel } : item)),
  })).filter((g) => g.items.length > 0);
}

export interface ShellOptions {
  title: string;
  activeNav?: string;
  subtitle?: string;
  dark?: boolean;
  kioskOnly?: boolean;
}

/**
 * Light or dark, before the page draws (so it never flashes light): the
 * choice this browser saved (dn-theme: auto, light or dark), auto following
 * the device. The header's switch changes it (apps/web/src/theme.ts).
 */
const THEME_SCRIPT = `<script>(function () {
  var pref = 'auto';
  try { pref = localStorage.getItem('dn-theme') || 'auto'; } catch (e) {}
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme-follows', '');
})();</script>`;

export function renderShell(ctx: PageContext, opts: ShellOptions, body: Html): Html {
  const groups = opts.kioskOnly ? [] : visibleNavGroups(ctx);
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
      <span id="dn-timer-pill" class="dn-pill"><span class="dn-dot"></span><span>Timer</span></span>
    </div>
  </header>
  <div class="dn-body">
    <aside id="dn-sidebar" class="dn-sidebar">
      <nav>
        ${groups.map((g) => html`<div class="dn-nav-group">
          <div class="dn-nav-label">${g.phase}</div>
          ${g.items.map((item) => html`<a href="${item.href}" class="dn-nav-link${item.id === opts.activeNav ? ' active' : ''}">${item.label}</a>`)}
        </div>`)}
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
