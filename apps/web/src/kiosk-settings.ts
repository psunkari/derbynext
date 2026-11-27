// The Screens's settings for displays that have them: which standings
// to show, award confetti, the QR code's link, and which groups Please Check
// In lists. Saved as the screen's display parameters.

import type { KioskSummaryItem, KiosksResponse } from './types.ts';

type Save = (params: Record<string, unknown>) => void;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const l = el('label', 'dn-kiosk-field');
  l.append(el('span', '', label), control);
  return l;
}

function textInput(value: unknown, placeholder: string, onSave: (v: string) => void): HTMLInputElement {
  const input = el('input', 'dn-input');
  input.type = 'text';
  input.value = typeof value === 'string' ? value : '';
  input.placeholder = placeholder;
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') input.blur(); });
  input.addEventListener('change', () => onSave(input.value.trim()));
  return input;
}

function groupChecks(data: KiosksResponse, params: Record<string, unknown>, onSave: (ids: number[]) => void): HTMLElement {
  const chosen = new Set(Array.isArray(params['classids']) ? (params['classids'] as unknown[]).map(Number) : []);
  const box = el('div', 'dn-kiosk-groups');
  for (const c of data.choices.classes) {
    const l = el('label', 'dn-kiosk-check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = chosen.has(c.classid);
    cb.addEventListener('change', () => {
      if (cb.checked) chosen.add(c.classid);
      else chosen.delete(c.classid);
      onSave([...chosen]);
    });
    l.append(cb, el('span', '', c.name));
    box.appendChild(l);
  }
  const wrap = el('div');
  wrap.append(box, el('div', 'dn-kiosk-hint', 'None checked means every group.'));
  return wrap;
}

/** The settings controls for this screen's display, or null if it has none. */
export function displaySettings(k: KioskSummaryItem, data: KiosksResponse, save: Save): HTMLElement | null {
  const page = k.page.replaceAll('\\', '/');
  const params = { ...k.parameters };
  const box = el('div', 'dn-kiosk-settings');
  const put = (changes: Record<string, unknown>) => {
    const next = { ...params, ...changes };
    for (const [key, v] of Object.entries(next)) {
      if (v === '' || v === undefined || (Array.isArray(v) && v.length === 0)) delete next[key];
    }
    save(next);
  };

  if (page.endsWith('/standings.kiosk')) {
    const select = el('select', 'dn-select');
    const auto = el('option', '', 'First available');
    auto.value = '';
    select.appendChild(auto);
    data.choices.standings.forEach((c, i) => {
      const opt = el('option', '', c.name);
      opt.value = String(i);
      const v = c.value;
      if (('key' in v && v['key'] === params['key']) || ('classid' in v && Number(v['classid']) === Number(params['classid']))
        || ('rankid' in v && Number(v['rankid']) === Number(params['rankid']))) opt.selected = true;
      select.appendChild(opt);
    });
    select.addEventListener('change', () => {
      const choice = data.choices.standings[Number(select.value)];
      save(choice && select.value !== '' ? { ...choice.value } : {});
    });
    box.appendChild(field('Show results for', select));
    return box;
  }
  if (page.endsWith('/gallery.kiosk')) {
    const l = el('label', 'dn-kiosk-check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = params['racers'] === true;
    cb.addEventListener('change', () => save({ ...params, racers: cb.checked }));
    l.append(cb, el('span', '', 'Racers\' own photos too, not just cars (only if your club allows it)'));
    const secs = el('select', 'dn-select');
    for (const n of [5, 7, 10, 15]) {
      const o = el('option', '', `${n} seconds`);
      o.value = String(n);
      o.selected = Number(params['seconds'] ?? 7) === n;
      secs.appendChild(o);
    }
    secs.addEventListener('change', () => save({ ...params, seconds: Number(secs.value) }));
    box.append(l, field('Each photo for', secs));
    return box;
  }
  if (page.endsWith('/award-presentations.kiosk')) {
    const l = el('label', 'dn-kiosk-check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = params['confetti'] !== false;
    cb.addEventListener('change', () => save({ ...params, confetti: cb.checked }));
    l.append(cb, el('span', '', 'Confetti when the winner is revealed'));
    box.appendChild(l);
    return box;
  }
  if (page.endsWith('/qrcode.kiosk')) {
    box.append(
      field('Title', textInput(params['title'], 'Vote for your favorite cars', (v) => put({ title: v }))),
      field('Link', textInput(params['content'], new URL('vote', document.baseURI).href, (v) => put({ content: v }))),
    );
    return box;
  }
  if (page.endsWith('/please-check-in.kiosk')) {
    box.appendChild(field('Groups to list', groupChecks(data, params, (ids) => put({ classids: ids }))));
    return box;
  }
  return null;
}
