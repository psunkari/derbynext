// The other kiosk displays: award presentations, please check in, QR code,
// welcome, flag, about, and identify.

import { drawQr } from '../qr.ts';
import type { Display } from './common.ts';
import { banner, classidsParam, el, getJson, refresher, siteUrl, sleep } from './common.ts';

interface CurrentAward {
  key: string;
  awardname: string;
  reveal: boolean;
  carnumber: number | null;
  carname: string | null;
  recipient: string;
  subgroup?: string | null;
  headphoto?: string;
  carphoto?: string;
}

export const awardDisplay: Display = (root, params, env) => {
  root.className = 'dk-display dk-award';
  const confetti = params['confetti'] !== false;
  const name = el('div', 'dk-award-name', 'Award Presentation');
  const reveal = el('div', 'dk-award-reveal');
  const video = el('video', 'dk-confetti');
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.src = '/confetti.webm';
  root.append(el('div', 'dk-award-ribbon'), name, reveal, video);
  let shownKey: string | null = null;
  let revealed = false;
  let confettiTimer = 0;

  const stopConfetti = (): void => {
    clearTimeout(confettiTimer);
    video.classList.remove('dk-playing');
    video.pause();
    video.currentTime = 0;
  };

  const load = async (): Promise<void> => {
    const data = await getJson<{ current: CurrentAward | null }>('api/kiosk/award');
    if (!data) return;
    const a = data.current;
    if (!a) {
      name.textContent = 'Award Presentation';
      reveal.replaceChildren();
      root.classList.remove('dk-revealed');
      shownKey = null;
      revealed = false;
      stopConfetti();
      return;
    }
    const keyChanged = a.key !== shownKey;
    if (keyChanged) {
      shownKey = a.key;
      revealed = false;
      stopConfetti();
      root.classList.remove('dk-revealed');
      name.textContent = a.awardname;
      reveal.replaceChildren();
    }
    if (a.reveal && (!revealed || keyChanged)) {
      const photos = el('div', 'dk-award-photos');
      for (const src of [a.headphoto, a.carphoto]) {
        if (!src) continue;
        const img = el('img');
        img.src = siteUrl(src);
        img.alt = '';
        photos.appendChild(img);
      }
      const who = el('div', 'dk-award-recipient', a.recipient ?? '');
      const car = el('div', 'dk-award-car', [a.carnumber !== null && a.carnumber !== undefined ? `Car ${a.carnumber}` : '', a.carname ?? '', a.subgroup ?? '']
        .filter(Boolean).join(' · '));
      reveal.replaceChildren(photos, who, car);
      root.classList.add('dk-revealed');
      if (confetti && !revealed) {
        await sleep(500);
        video.classList.add('dk-playing');
        void video.play().catch(() => {});
        // The clip is 10 seconds; let it play twice
        confettiTimer = window.setTimeout(stopConfetti, 20500);
      }
    } else if (!a.reveal) {
      reveal.replaceChildren();
      root.classList.remove('dk-revealed');
      stopConfetti();
    }
    revealed = a.reveal;
  };
  const stop = refresher(env.live, load, 1000, (x) => x.startsWith('award'));
  return () => {
    stop();
    stopConfetti();
  };
};

export const checkInDisplay: Display = (root, params, env) => {
  root.className = 'dk-display dk-check-in';
  const ids = classidsParam(params);
  const load = async (): Promise<void> => {
    const data = await getJson<{ groups: { group: string; names: string[] }[] }>(
      `api/kiosk/check-in${ids.length ? `?classids=${ids.join(',')}` : ''}`);
    if (!data) return;
    if (data.groups.length === 0) {
      const center = el('div', 'dk-center');
      center.appendChild(logo('dk-welcome-logo'));
      root.replaceChildren(banner('All Racers Have Checked In'), center);
      return;
    }
    const groups = el('div', 'dk-wanted');
    for (const g of data.groups) {
      const box = el('section', 'dk-wanted-group');
      box.appendChild(el('h2', '', g.group));
      const list = el('ul');
      for (const n of g.names) list.appendChild(el('li', '', n));
      box.appendChild(list);
      groups.appendChild(box);
    }
    root.replaceChildren(banner('Please Check In', 'These racers haven’t checked in yet'), groups);
  };
  return refresher(env.live, load, 30000, (a) => a.startsWith('racer'));
};

export const qrcodeDisplay: Display = (root, params, env) => {
  // At a race without the audience's phones, the welcome instead of a code to scan
  const check = async () => {
    const data = await getJson<{ phones?: boolean }>('api/kiosk/welcome');
    if (data?.phones === false) {
      centered(root, 'dk-welcome', logo('dk-welcome-logo'), el('div', 'dk-big-title', 'Welcome'), wordmark());
    } else if (!root.querySelector('.dk-qr')) {
      drawCode();
    }
  };
  const drawCode = () => {
    root.replaceChildren();
    qrcodeScreen(root, params);
  };
  return refresher(env.live, check, 60000, (a) => a.startsWith('settings') || a.startsWith('phones') || a.startsWith('plan'));
};

function qrcodeScreen(root: HTMLElement, params: Record<string, unknown>): void {
  root.className = 'dk-display dk-qrcode';
  const title = typeof params['title'] === 'string' && params['title'] ? params['title'] : 'Vote for your favorite cars';
  const content = typeof params['content'] === 'string' && params['content'] ? params['content'] : new URL('vote', document.baseURI).href;
  const box = el('div', 'dk-qr');
  root.append(banner(title), el('div', 'dk-center'));
  root.lastElementChild!.append(box, el('div', 'dk-qr-text', content));
  void drawQr(box, content, Math.floor(Math.min(window.innerWidth, window.innerHeight) * 0.6));
}

function centered(root: HTMLElement, className: string, ...children: HTMLElement[]): void {
  root.className = `dk-display ${className}`;
  const c = el('div', 'dk-center');
  c.append(...children);
  root.replaceChildren(c);
}

function image(src: string, className: string): HTMLImageElement {
  const img = el('img', className);
  img.src = src;
  img.alt = '';
  return img;
}

/** DerbyNext's name, "Next" in blue as in the logo. */
function wordmark(): HTMLElement {
  const name = el('div', 'dk-wordmark', 'Derby');
  name.appendChild(el('span', '', 'Next'));
  return name;
}

function logo(className: string): HTMLImageElement {
  const img = image('/img/kiosk-derbynext.png', className);
  img.alt = 'DerbyNext';
  return img;
}

export const welcomeDisplay: Display = (root, _params, env) => {
  let shown = '';
  const load = async () => {
    const data = await getJson<{ signup: string | null; open?: boolean }>('api/kiosk/welcome');
    const signup = data?.signup ? `${location.origin}${data.signup}` : '';
    if (signup === shown && root.firstChild) return;
    shown = signup;
    if (!signup) {
      centered(root, 'dk-welcome', logo('dk-welcome-logo'), el('div', 'dk-big-title', 'Welcome'), wordmark());
      return;
    }
    // The code to scan beside the welcome: to sign up while families can,
    // then to follow a racer with the family code from the check-in card
    const qr = el('div', 'dk-qr');
    const side = el('div', 'dk-welcome-signup');
    side.append(qr, el('div', 'dk-subtitle', data?.open !== false
      ? 'Families: scan to sign up your racer'
      : 'Families: scan, then enter the family code from your check-in card'));
    const main = el('div', 'dk-welcome-main');
    main.append(logo('dk-welcome-logo'), el('div', 'dk-big-title', 'Welcome'), wordmark());
    root.className = 'dk-display dk-welcome dk-welcome-split';
    root.replaceChildren(main, side);
    void drawQr(qr, signup, Math.floor(Math.min(window.innerWidth * 0.32, window.innerHeight * 0.55)));
  };
  return refresher(env.live, load, 60000, (a) => a.startsWith('signup') || a.startsWith('settings') || a.startsWith('phones') || a.startsWith('plan'));
};

export const flagDisplay: Display = (root) => {
  centered(root, 'dk-flag', image('image/flag', 'dk-flag-img'));
  return () => {};
};

export const aboutDisplay: Display = (root) => {
  centered(root, 'dk-about', logo('dk-logo'), el('div', 'dk-big-title', 'DerbyNext'),
    el('div', 'dk-subtitle', 'Open-source Pinewood Derby race management'),
    el('div', 'dk-small', 'Download for free: github.com/search?q=derbynext'));
  return () => {};
};

export const identifyDisplay: Display = (root, _params, env) => {
  const size = el('div', 'dk-small');
  const update = () => { size.textContent = `${window.innerWidth} × ${window.innerHeight}`; };
  update();
  window.addEventListener('resize', update);
  if (!env.name && env.code) {
    // A new screen: add it by typing its code on the Screens page
    const code = el('div', 'dk-pair-code');
    for (const ch of env.code) code.appendChild(el('span', '', ch));
    centered(root, 'dk-identify',
      logo('dk-pair-logo'),
      el('div', 'dk-subtitle', 'To add this screen, open Screens on the coordinator’s computer or phone and type'),
      code,
      el('div', 'dk-small', `${location.host}/kiosk-dashboard`));
  } else {
    centered(root, 'dk-identify',
      el('div', 'dk-subtitle', env.name ? 'This screen is' : 'This screen is called'),
      el('div', 'dk-big-title', env.name || env.madlib || env.address || 'Preview'),
      el('div', 'dk-small', env.address),
      size,
      el('div', 'dk-subtitle', 'Choose what it shows on Screens.'));
  }
  return () => window.removeEventListener('resize', update);
};
