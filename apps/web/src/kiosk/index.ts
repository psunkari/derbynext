// The kiosk screen (/kiosk): asks the server what this screen should show,
// shows it, and switches displays as soon as the Screens or a scene
// changes it, without reloading. /kiosk?page=... shows one display only.

import type { Display, KioskEnv, Params } from './common.ts';
import { Live, el, getJson } from './common.ts';
import { ondeckDisplay, resultsByRacerDisplay, standingsDisplay } from './lists.ts';
import { galleryDisplay } from './gallery.ts';
import { nowRacingDisplay } from './now-racing.ts';
import {
  aboutDisplay, awardDisplay, checkInDisplay, flagDisplay, identifyDisplay, qrcodeDisplay, welcomeDisplay,
} from './screens.ts';

/** Each display by the page name the dashboard and scenes use. */
export const DISPLAYS: Readonly<Record<string, Display>> = {
  'kiosks/now-racing.kiosk': nowRacingDisplay,
  'kiosks/ondeck.kiosk': ondeckDisplay,
  'kiosks/results-by-racer.kiosk': resultsByRacerDisplay,
  'kiosks/standings.kiosk': standingsDisplay,
  'kiosks/award-presentations.kiosk': awardDisplay,
  'kiosks/please-check-in.kiosk': checkInDisplay,
  'kiosks/gallery.kiosk': galleryDisplay,
  'kiosks/qrcode.kiosk': qrcodeDisplay,
  'kiosks/welcome.kiosk': welcomeDisplay,
  'kiosks/flag.kiosk': flagDisplay,
  'kiosks/derbynext.kiosk': aboutDisplay,
  'kiosks/derbynet.kiosk': aboutDisplay, // legacy DerbyNet database alias
  'kiosks/identify.kiosk': identifyDisplay,
};

/** Displays DerbyNext no longer has, and what a screen still set to one shows instead. */
export const RETIRED_DISPLAYS: Readonly<Record<string, string>> = {
  'kiosks/now-racing-columnar.kiosk': 'kiosks/now-racing.kiosk',
  'kiosks/now-racing-columnar-reversed.kiosk': 'kiosks/now-racing.kiosk',
  'kiosks/slideshow.kiosk': 'kiosks/gallery.kiosk',
  'kiosks/scale-MPH.kiosk': 'kiosks/welcome.kiosk',
};

interface Assignment {
  address: string;
  name: string;
  madlib: string;
  code?: string;
  page: string;
  parameters: Params;
  reload: boolean;
}

const unknownDisplay = (page: string): Display => (root) => {
  root.className = 'dk-display';
  const c = el('div', 'dk-center');
  c.append(el('div', 'dk-subtitle', 'This display isn’t available on this screen:'), el('div', 'dk-small', page));
  root.replaceChildren(c);
  return () => {};
};

function parseParams(text: string): Params {
  try {
    const v: unknown = JSON.parse(text || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Params : {};
  } catch {
    return {};
  }
}

/**
 * A screen in a browser (not a kiosk-mode browser) gets a hint to tap for
 * full screen; a tap or click anywhere then makes the page fill the screen.
 */
function offerFullScreen(): void {
  if (window.self !== window.top || !document.fullscreenEnabled || window.matchMedia('(display-mode: fullscreen)').matches) return;
  const hint = el('button', 'dk-fullscreen-hint', 'Tap for full screen');
  hint.type = 'button';
  document.body.appendChild(hint);
  const sync = () => { hint.hidden = Boolean(document.fullscreenElement); };
  const go = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
  };
  document.addEventListener('fullscreenchange', sync);
  document.addEventListener('click', go);
  // The hint fades after a while; a tap still works
  setTimeout(() => hint.classList.add('faded'), 15000);
}

export function initKioskApp(): void {
  const app = document.getElementById('dn-kiosk-app');
  if (!app) return;
  const live = new Live();
  live.start();
  const env: KioskEnv = { address: app.dataset['address'] ?? '', name: '', madlib: '', live };
  const offline = el('div', 'dk-offline', 'Reconnecting to DerbyNext…');
  offline.hidden = true;
  document.body.appendChild(offline);
  offerFullScreen();

  let current = '';
  let stop: () => void = () => {};
  const mount = (page: string, params: Params): void => {
    const signature = `${page}#${JSON.stringify(params)}`;
    if (signature === current) return;
    current = signature;
    stop();
    const root = el('main', 'dk-display');
    app.replaceChildren(root);
    app.dataset['showing'] = page;
    const name = page.replaceAll('\\', '/');
    const display = DISPLAYS[name] ?? DISPLAYS[RETIRED_DISPLAYS[name] ?? ''] ?? unknownDisplay(page);
    try {
      stop = display(root, params, env);
    } catch (err) {
      console.error(err);
      stop = () => {};
    }
  };

  const fixed = app.dataset['page'];
  if (fixed) {
    mount(fixed, parseParams(app.dataset['parameters'] ?? ''));
    return;
  }

  // Keep in touch with the server: it's how the dashboard knows this screen
  // is there, and how this screen learns what to show.
  let failures = 0;
  const check = async (): Promise<void> => {
    const a = await getJson<Assignment>(`api/kiosk/assignment?${new URLSearchParams({ address: env.address })}`);
    if (!a) {
      offline.hidden = ++failures < 3;
      return;
    }
    failures = 0;
    offline.hidden = true;
    if (a.reload) {
      location.reload();
      return;
    }
    const renamed = a.name !== env.name;
    env.name = a.name;
    env.madlib = a.madlib;
    const recoded = a.code !== env.code;
    env.code = a.code;
    if ((renamed || recoded) && a.page.endsWith('identify.kiosk')) current = '';
    document.title = a.name ? `${a.name} — DerbyNext Kiosk` : 'DerbyNext Kiosk';
    mount(a.page, a.parameters);
  };
  void check();
  setInterval(() => void check(), 5000);
  live.onChange((action) => {
    if (/^(kiosk|scene|playlist)\./.test(action) || action.startsWith('heat.select')) void check();
  });
}
