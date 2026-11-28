// Screens page client module for DerbyNext: name each screen,
// choose what it shows, preview it, and switch scenes.

import { displaySettings } from './kiosk-settings.ts';
import { action, failed } from './ui.ts';
import type { KioskSummaryItem, KiosksResponse, SceneItem } from './types.ts';

/** The address screens opened with /kiosk?page=... poll with; not a screen to manage. */
const PAGE_PARAM = 'page-param';
const PREVIEW_WIDTH = 1280;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

const PAGE_LABELS: Record<string, string> = {
  derbynext: 'About DerbyNext',
  derbynet: 'About DerbyNext',
  gallery: 'Photo Gallery',
  identify: 'Identify (shows its address)',
  ondeck: 'Up Next',
  qrcode: 'QR Code',
  'results-by-racer': 'Racer Times',
  standings: 'Results',
};

/** A kiosk page's name for people: "now-racing" or "kiosks/now-racing.kiosk" as "Now Racing". */
export function pageLabel(page: string): string {
  const base = (page.split('/').pop() ?? page).replace(/\.kiosk$/, '');
  if (base === '') return 'Nothing yet';
  return PAGE_LABELS[base] ?? base.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

export function kioskPreviewUrl(page: string, params: Record<string, unknown> = {}): string {
  const q = new URLSearchParams({ page: page.replaceAll('\\', '/') });
  if (Object.keys(params).length > 0) q.set('parameters', JSON.stringify(params));
  return `kiosk?${q}`;
}

/** Where a kiosk's name puts it in each scene, for the card's hint. */
export function sceneRoles(name: string, scenes: SceneItem[]): string[] {
  if (!name) return [];
  return scenes.filter((s) => s.kiosks.some((k) => k.name === name)).map((s) => s.name);
}

export function initKiosksPage(showToast: (msg: string) => void): void {
  const root = document.getElementById('dn-kiosks-root');
  if (!root) return;

  const scenesEl = document.getElementById('dn-kiosks-scenes');
  const listEl = document.getElementById('dn-kiosks-list');
  const namesList = document.getElementById('dn-kiosk-names');
  const previews = new Set<string>();
  let latest: KiosksResponse | null = null;

  const assignKiosk = async (payload: Record<string, unknown>, successMsg: string): Promise<void> => {
    try {
      const res = await fetch('api/kiosks/assign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        showToast(errData.message ?? 'Failed to update kiosk.');
        return;
      }
      render((await res.json()) as KiosksResponse, true);
      showToast(successMsg);
    } catch {
      showToast('Network error updating kiosk.');
    }
  };

  const renderScenes = (data: KiosksResponse): void => {
    if (!scenesEl) return;
    scenesEl.replaceChildren();
    if (data.scenes.length === 0) {
      scenesEl.appendChild(el('span', '', 'No scenes configured.'));
      return;
    }
    for (const s of data.scenes) {
      const isActive = String(s.sceneid) === data.currentScene;
      const btn = el('button', isActive ? 'dn-scene active' : 'dn-scene');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(isActive));
      const title = el('span', 'dn-scene-name', s.name);
      if (isActive) title.appendChild(el('span', 'dn-pill', 'Showing'));
      const map = el('span', 'dn-scene-map');
      if (s.kiosks.length === 0) {
        map.textContent = 'Changes no screens';
      } else {
        for (const k of s.kiosks) {
          const line = el('span', '', `${k.name}: ${pageLabel(k.pageName)}`);
          line.style.display = 'block';
          map.appendChild(line);
        }
      }
      btn.append(title, map);
      btn.addEventListener('click', () => {
        void assignKiosk({ sceneid: s.sceneid }, `Scene applied: ${s.name}`);
      });
      scenesEl.appendChild(btn);
    }
  };

  const renderNames = (data: KiosksResponse): void => {
    if (!namesList) return;
    const names = [...new Set(data.scenes.flatMap((s) => s.kiosks.map((k) => k.name)))];
    namesList.replaceChildren(...names.map((n) => {
      const opt = el('option');
      opt.value = n;
      return opt;
    }));
  };

  const preview = (k: KioskSummaryItem): HTMLElement => {
    const box = el('div', 'dn-kiosk-preview');
    const frame = el('iframe');
    frame.src = kioskPreviewUrl(k.page, k.parameters);
    frame.title = `Preview of ${k.name || k.address}`;
    frame.setAttribute('tabindex', '-1');
    box.appendChild(frame);
    const fit = () => {
      frame.style.transform = `scale(${box.clientWidth / PREVIEW_WIDTH})`;
    };
    new ResizeObserver(fit).observe(box);
    return box;
  };

  const kioskCard = (k: KioskSummaryItem, data: KiosksResponse): HTMLElement => {
    const card = el('div', 'dn-card');
    card.dataset['address'] = k.address;
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.gap = '10px';

    // Name, and where it was last seen
    const header = el('div');
    header.style.display = 'flex';
    header.style.alignItems = 'center';
    header.style.gap = '8px';
    const nameInput = el('input', 'dn-input');
    nameInput.type = 'text';
    nameInput.value = k.name;
    nameInput.placeholder = 'Name this screen';
    nameInput.setAttribute('list', 'dn-kiosk-names');
    nameInput.setAttribute('aria-label', `Name for screen ${k.address}`);
    nameInput.style.flex = '1';
    nameInput.style.minWidth = '0';
    nameInput.style.fontWeight = '600';
    nameInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') nameInput.blur();
      if (ev.key === 'Escape') {
        nameInput.value = k.name;
        nameInput.blur();
      }
    });
    nameInput.addEventListener('change', () => {
      const name = nameInput.value.trim();
      if (name === k.name) return;
      void assignKiosk({ address: k.address, name }, name ? `Screen named ${name}` : 'Screen name cleared');
    });
    const ageBadge = el('span', 'dn-pill dn-mono', k.reload ? 'Reloading…' : `${k.age}s ago`);
    ageBadge.style.fontSize = '11px';
    ageBadge.title = 'Last heard from';
    header.append(nameInput, ageBadge);

    const meta = el('div', 'dn-mono');
    meta.style.fontSize = '12px';
    meta.style.color = 'var(--dn-muted)';
    meta.style.overflowWrap = 'anywhere';
    const roles = sceneRoles(k.name, data.scenes);
    meta.textContent = `${k.address} · ${
      !k.name ? 'unnamed: scenes leave it alone'
        : roles.length ? `scenes: ${roles.join(', ')}`
          : 'no scene uses this name'}`;

    // What it shows
    const controls = el('div');
    controls.style.display = 'flex';
    controls.style.flexWrap = 'wrap';
    controls.style.alignItems = 'center';
    controls.style.gap = '8px';
    const select = el('select', 'dn-select');
    select.style.flex = '1 1 160px';
    select.style.minWidth = '0';
    select.setAttribute('aria-label', `Page shown on ${k.name || k.address}`);
    for (const p of data.pages) {
      const opt = el('option', '', pageLabel(p.brief));
      opt.value = p.full;
      select.appendChild(opt);
    }
    if (k.page && !data.pages.some((p) => p.full === k.page)) {
      const fallback = el('option', '', pageLabel(k.pageName || k.page));
      fallback.value = k.page;
      select.appendChild(fallback);
    }
    select.value = k.page;
    select.addEventListener('change', () => {
      void assignKiosk({ address: k.address, page: select.value }, `${k.name || 'Screen'} now shows ${select.selectedOptions[0]?.textContent ?? ''}`);
    });

    const previewBtn = el('button', 'dn-btn', previews.has(k.address) ? 'Hide Preview' : 'Preview');
    previewBtn.type = 'button';
    previewBtn.addEventListener('click', () => {
      if (previews.has(k.address)) previews.delete(k.address);
      else previews.add(k.address);
      if (latest) render(latest, true);
    });
    const open = el('a', 'dn-btn', 'Open');
    open.href = kioskPreviewUrl(k.page, k.parameters);
    open.target = '_blank';
    open.rel = 'noopener';
    open.title = 'Open what this screen shows in a new tab';
    const reloadBtn = el('button', 'dn-btn', 'Reload');
    reloadBtn.type = 'button';
    reloadBtn.title = 'Make the screen reload its page';
    reloadBtn.addEventListener('click', () => {
      void assignKiosk({ address: k.address, reload: true }, 'Kiosk reload queued');
    });
    controls.append(select, previewBtn, open, reloadBtn);

    card.append(header, meta, controls);
    const settings = displaySettings(k, data, (params) => {
      void assignKiosk({ address: k.address, params }, 'Display settings saved');
    });
    if (settings) card.appendChild(settings);
    if (previews.has(k.address) && k.page) card.appendChild(preview(k));
    return card;
  };

  const render = (data: KiosksResponse, force = false): void => {
    latest = data;
    renderScenes(data);
    renderNames(data);
    if (!listEl) return;
    // Don't redraw under someone typing a name or choosing a page
    if (!force && listEl.contains(document.activeElement) && document.activeElement !== document.body) return;
    const kiosks = data.kiosks.filter((k) => k.address !== PAGE_PARAM);
    // Keep running previews running when nothing about them changed
    const keep = new Map<string, HTMLElement>();
    for (const card of listEl.querySelectorAll<HTMLElement>('[data-address]')) {
      const frame = card.querySelector('.dn-kiosk-preview');
      if (frame) keep.set(`${card.dataset['address']}|${card.querySelector('iframe')?.getAttribute('src') ?? ''}`, frame as HTMLElement);
    }
    listEl.replaceChildren();
    if (kiosks.length === 0) {
      const empty = el('div', 'dn-card', 'No screens connected yet. Open the address above on a screen to add it.');
      empty.style.color = 'var(--dn-muted)';
      listEl.appendChild(empty);
      return;
    }
    for (const k of kiosks) {
      const card = kioskCard(k, data);
      const old = keep.get(`${k.address}|${kioskPreviewUrl(k.page, k.parameters)}`);
      const fresh = card.querySelector('.dn-kiosk-preview');
      if (old && fresh) fresh.replaceWith(old);
      listEl.appendChild(card);
    }
  };

  const loadKiosks = async (): Promise<void> => {
    try {
      const res = await fetch('api/kiosks');
      if (!res.ok) return;
      render((await res.json()) as KiosksResponse);
    } catch {
      // Ignore transient network errors
    }
  };

  // Add a screen by the code it shows (4-letter LAN code on Desktop or 6+ char /pair code on Hosted)
  const pairForm = document.getElementById('dn-pair-form') as HTMLFormElement | null;
  const pairCode = document.getElementById('dn-pair-code') as HTMLInputElement | null;
  pairCode?.addEventListener('input', () => {
    pairCode.value = pairCode.value.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
  });
  pairForm?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!pairCode || pairCode.value.replace(/-/g, '').length < 4) return;
    const btn = pairForm.querySelector('button');
    if (btn) btn.disabled = true;
    void action('kiosk.pair', { code: pairCode.value }).then((r) => {
      showToast(`Screen added as ${String(r['name'])}`);
      pairCode.value = '';
      return loadKiosks();
    }).catch(failed).finally(() => { if (btn) btn.disabled = false; });
  });

  const editScenesBtn = document.getElementById('dn-edit-scenes-btn');
  const scenesInline = document.getElementById('dn-scenes-inline');
  editScenesBtn?.addEventListener('click', () => {
    if (!scenesInline) return;
    scenesInline.hidden = !scenesInline.hidden;
    editScenesBtn.textContent = scenesInline.hidden ? 'Edit Scenes' : 'Done Editing Scenes';
  });

  window.addEventListener('dn:state', () => {
    void loadKiosks();
  });
  // Screens come and go without race events
  setInterval(() => {
    if (document.visibilityState === 'visible') void loadKiosks();
  }, 5000);

  void loadKiosks();
}
