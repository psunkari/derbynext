// The photo gallery for breaks: each car photo (and the racer's own photo,
// when the display is set to show them) full screen for a few seconds, with
// the car number, name and group. The list refreshes as photos arrive.

import type { Display } from './common.ts';
import { banner, el, getJson, numberParam, siteUrl } from './common.ts';

interface GalleryPhoto { carnumber: string | number; name: string; carname: string; group: string; car: string; racer: string }

export const galleryDisplay: Display = (root, params, env) => {
  root.className = 'dk-display dk-gallery';
  const withRacers = params['racers'] === true || params['racers'] === 1 || params['racers'] === '1';
  const seconds = Math.max(3, numberParam(params, 'seconds') ?? 7);
  let photos: GalleryPhoto[] = [];
  let index = -1;
  let stopped = false;

  const load = async () => {
    const data = await getJson<{ photos: GalleryPhoto[] }>(`api/kiosk/gallery${withRacers ? '?racers=1' : ''}`);
    if (data) photos = data.photos;
  };

  const slide = (p: GalleryPhoto): HTMLElement => {
    const s = el('div', 'dk-gallery-slide');
    const pics = el('div', `dk-gallery-pics${p.car && p.racer ? ' two' : ''}`);
    for (const src of [p.racer, p.car]) {
      if (!src) continue;
      const img = el('img', 'dk-gallery-img');
      img.src = siteUrl(src);
      img.alt = '';
      pics.appendChild(img);
    }
    const caption = el('div', 'dk-gallery-caption');
    caption.append(el('span', 'dk-gallery-num', `#${p.carnumber}`), el('span', 'dk-gallery-name', p.name));
    if (p.carname) caption.appendChild(el('span', 'dk-gallery-carname', `“${p.carname}”`));
    caption.appendChild(el('span', 'dk-gallery-group', p.group));
    s.append(pics, caption);
    return s;
  };

  const next = () => {
    if (stopped) return;
    if (photos.length === 0) {
      const c = el('div', 'dk-center');
      c.append(el('div', 'dk-subtitle', 'Car photos appear here as they are taken.'));
      root.replaceChildren(banner('Our Cars'), c);
      return;
    }
    index = (index + 1) % photos.length;
    const s = slide(photos[index]!);
    const old = root.querySelector('.dk-gallery-slide');
    if (!root.querySelector('.dk-banner')) root.replaceChildren(banner('Our Cars'));
    root.appendChild(s);
    requestAnimationFrame(() => s.classList.add('in'));
    if (old) {
      old.classList.remove('in');
      setTimeout(() => old.remove(), 1200);
    }
    // Pick up new photos at the end of each lap
    if (index === photos.length - 1) void load();
  };

  const off = env.live.onChange((a) => { if (a.startsWith('photo')) void load(); });
  void load().then(next);
  const timer = setInterval(next, seconds * 1000);
  return () => {
    stopped = true;
    off();
    clearInterval(timer);
  };
};
