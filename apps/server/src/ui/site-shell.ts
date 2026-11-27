// Shared HTML shell for top-level hosted pages (/account, /account/new-race,
// /admin): matches the race pages' header, sidebar, theme switcher, and
// design-system tokens in website/css/derbynext.css without loading the
// race-only SSE client.

import { escapeHtml } from '../http/html.ts';

export interface SiteNavItem {
  id: string;
  label: string;
  href: string;
}

export interface SiteNavGroup {
  label: string;
  items: SiteNavItem[];
}

export interface SiteShellOptions {
  title: string;
  subtitle?: string;
  titleSuffix?: string;
  /** Narrow centered layout for sign-in / account forms; wide for admin tables. */
  narrow?: boolean;
  /** Optional sidebar navigation groups (used by /admin). */
  navGroups?: SiteNavGroup[];
  activeNav?: string;
  /** Optional right-side header links (e.g. Admin, Your account). */
  headerLinks?: { label: string; href: string }[];
  /** Optional footer text/link in the sidebar. */
  sidebarFooter?: string;
}

const THEME_INIT_SCRIPT = `<script>(function () {
  var pref = 'auto';
  try { pref = localStorage.getItem('dn-theme') || 'auto'; } catch (e) {}
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme-follows', '');
})();</script>`;

const SITE_UI_SCRIPT = `<script>(function () {
  var btn = document.getElementById('dn-theme-btn');
  var root = document.documentElement;
  var labels = {
    auto: { icon: '\\u25d0', text: 'Auto: follows this device' },
    light: { icon: '\\u2600', text: 'Light' },
    dark: { icon: '\\u263e', text: 'Dark' }
  };
  var media = window.matchMedia && matchMedia('(prefers-color-scheme: dark)');
  var pref = 'auto';
  try { var saved = localStorage.getItem('dn-theme'); if (saved === 'light' || saved === 'dark') pref = saved; } catch (e) {}
  function apply() {
    var dark = pref === 'dark' || (pref === 'auto' && Boolean(media && media.matches));
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    if (btn) {
      btn.textContent = labels[pref].icon;
      btn.title = 'Theme: ' + labels[pref].text + '. Click to change.';
      btn.setAttribute('aria-label', 'Theme: ' + labels[pref].text);
    }
  }
  if (btn) {
    btn.addEventListener('click', function () {
      pref = pref === 'auto' ? 'light' : pref === 'light' ? 'dark' : 'auto';
      try { if (pref === 'auto') localStorage.removeItem('dn-theme'); else localStorage.setItem('dn-theme', pref); } catch (e) {}
      apply();
    });
  }
  if (media && media.addEventListener) media.addEventListener('change', function () { if (pref === 'auto') apply(); });
  apply();
  var menuBtn = document.getElementById('dn-menu-btn');
  var sidebar = document.getElementById('dn-sidebar');
  if (menuBtn && sidebar) menuBtn.addEventListener('click', function () { sidebar.classList.toggle('open'); });
})();</script>`;

export function renderSiteShell(opts: SiteShellOptions, body: string): string {
  const e = escapeHtml;
  const hasSidebar = Boolean(opts.navGroups && opts.navGroups.length > 0);
  const titleSuffix = opts.titleSuffix ?? 'DerbyNext';
  const headerLinks = (opts.headerLinks ?? [])
    .map((l) => `<a href="${e(l.href)}" class="dn-btn dn-btn-sm">${e(l.label)}</a>`)
    .join('');

  const sidebarHtml = hasSidebar
    ? `<aside id="dn-sidebar" class="dn-sidebar">
      <nav>
        ${opts.navGroups!.map((g) => `<div class="dn-nav-group">
          <div class="dn-nav-label">${e(g.label)}</div>
          ${g.items.map((item) => `<a href="${e(item.href)}" class="dn-nav-link${item.id === opts.activeNav ? ' active' : ''}">${e(item.label)}</a>`).join('')}
        </div>`).join('')}
      </nav>
      ${opts.sidebarFooter ? `<div class="dn-sidebar-footer">${opts.sidebarFooter}</div>` : ''}
    </aside>`
    : '';

  const mainClass = opts.narrow ? 'dn-main dn-site-narrow' : 'dn-main';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>${e(opts.title)} — ${e(titleSuffix)}</title>
<link rel="icon" href="/favicon.ico" sizes="any"/>
<link rel="icon" href="/img/derbynext-logo.svg" type="image/svg+xml"/>
<link rel="apple-touch-icon" href="/img/apple-touch-icon.png"/>
<link rel="stylesheet" type="text/css" href="/css/derbynext.css"/>
${THEME_INIT_SCRIPT}
</head>
<body>
<div class="dn-app">
  <header class="dn-header">
    <div class="dn-brand">
      ${hasSidebar ? '<button id="dn-menu-btn" class="dn-menu-btn" type="button" aria-label="Toggle navigation">☰</button>' : ''}
      <a href="/account" class="dn-brand">
        <img class="dn-logo" src="/img/derbynext-logo.svg" alt="" width="32" height="32"/>
        <div>
          <div class="dn-brand-title">DerbyNext</div>
          <div class="dn-brand-sub">${e(opts.subtitle ?? 'Hosted Pinewood Derby')}</div>
        </div>
      </a>
    </div>
    <div class="dn-pills">
      ${headerLinks}
      <button id="dn-theme-btn" class="dn-theme-btn" type="button" aria-label="Light or dark"></button>
    </div>
  </header>
  <div class="dn-body">
    ${sidebarHtml}
    <main class="${mainClass}">
      ${body}
    </main>
  </div>
</div>
${SITE_UI_SCRIPT}
</body>
</html>
`;
}
