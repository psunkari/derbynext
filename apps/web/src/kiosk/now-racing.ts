// Now Racing: the heat on the track, lane by lane, then its results as they
// come in (places revealed last to first). When racing moves on to the next
// heat, the finished heat's results stay up a few seconds first, as DerbyNet's
// board does. Beside it, Up Next shows the round's next heat, so its racers
// can head to their lanes.

import type { Display, KioskHeat, KioskLane } from './common.ts';
import { el, getJson, refresher, sleep } from './common.ts';

const LINGER_MS = 8000;
const PLACE_STAGGER_MS = 450;

const heatKey = (h: { roundid: number; heat: number }): string => `${h.roundid}:${h.heat}`;

function placeLabel(place: number | null): string {
  if (place === null) return '';
  const s = ['th', 'st', 'nd', 'rd'];
  const v = place % 100;
  return place + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}

function title(h: KioskHeat): string {
  if (h.roundid === 0 || h.lanes.length === 0) return 'Waiting for the next heat';
  const round = h.round > 1 ? ` · Round ${h.round}` : '';
  return `${h.className}${round} · Heat ${h.heat} of ${h.numberOfHeats}`;
}

/** Every lane on the track, with whoever's racing in it (or nobody). */
function allLanes(h: KioskHeat): (KioskLane | { lane: number; empty: true })[] {
  const n = Math.max(h.laneCount, ...h.lanes.map((l) => l.lane), 0);
  return Array.from({ length: n }, (_, i) => h.lanes.find((l) => l.lane === i + 1) ?? { lane: i + 1, empty: true as const });
}

function laneColor(h: KioskHeat, lane: number): string {
  const c = h.laneColors[lane - 1];
  return c && c !== 'none' ? c : '';
}

export const nowRacingDisplay: Display = (root, _params, env) => {
  root.className = 'dk-display dk-now-racing';
  const header = el('header', 'dk-banner');
  const titleEl = el('div', 'dk-banner-title', 'Now Racing');
  const status = el('div', 'dk-banner-sub');
  header.append(titleEl, status);
  const board = el('div', 'dk-board');
  const trouble = el('div', 'dk-trouble', 'Check the timer');
  trouble.hidden = true;
  header.insertBefore(trouble, status);
  const simulated = el('div', 'dk-simulated', 'Simulated timer');
  simulated.hidden = true;
  header.insertBefore(simulated, status);
  const upNext = el('aside', 'dk-upnext');
  upNext.hidden = true;
  const body = el('div', 'dk-nr-body');
  body.append(board, upNext);
  root.append(header, body);

  let shown: KioskHeat | null = null;
  /** Heats whose results have been revealed already */
  const revealed = new Set<string>();
  let lingerUntil = 0;
  let animation = 0;

  const laneRow = (h: KioskHeat, entry: KioskLane | { lane: number; empty: true }): HTMLElement => {
    const row = el('div', 'dk-lane');
    row.dataset['lane'] = String(entry.lane);
    const color = laneColor(h, entry.lane);
    const num = el('div', `dk-lane-num${color ? ` ${color}_solid_color` : ''}`, entry.lane);
    row.appendChild(num);
    if ('empty' in entry) {
      row.classList.add('dk-empty');
      row.appendChild(el('div', 'dk-racer'));
      return row;
    }
    row.appendChild(el('div', 'dk-carno', entry.carNumber ?? ''));
    const racer = el('div', 'dk-racer');
    racer.appendChild(el('div', 'dk-name', entry.name));
    const sub = [entry.carName, entry.subgroup].filter(Boolean).join(' · ');
    if (sub) racer.appendChild(el('div', 'dk-carname', sub));
    row.appendChild(racer);
    const result = el('div', 'dk-result');
    result.appendChild(el('div', 'dk-time', h.usePoints ? '' : entry.time));
    if (!h.usePoints) result.appendChild(el('div', 'dk-speed', entry.speed ? `${entry.speed} mph` : ''));
    row.appendChild(result);
    row.appendChild(el('div', 'dk-place', placeLabel(entry.place)));
    return row;
  };

  /** The next heat's racers, lane by lane (hidden after a round's last heat). */
  const drawUpNext = (h: KioskHeat): void => {
    upNext.hidden = !h.next;
    root.classList.toggle('dk-with-next', Boolean(h.next));
    if (!h.next) {
      upNext.replaceChildren();
      return;
    }
    const entries = [...h.next.lanes].sort((a, b) => a.lane - b.lane).map((l) => {
      const row = el('div', 'dk-next-lane');
      const color = laneColor(h, l.lane);
      row.appendChild(el('div', `dk-lane-num${color ? ` ${color}_solid_color` : ''}`, l.lane));
      row.appendChild(el('div', 'dk-carno', l.carNumber ?? ''));
      const racer = el('div', 'dk-racer');
      racer.appendChild(el('div', 'dk-name', l.name));
      if (l.carName) racer.appendChild(el('div', 'dk-carname', l.carName));
      row.appendChild(racer);
      return row;
    });
    const list = el('div', 'dk-next-lanes');
    list.style.setProperty('--dk-next', String(Math.max(1, entries.length)));
    list.append(...entries);
    upNext.replaceChildren(
      el('div', 'dk-next-label', 'Up next'),
      el('div', 'dk-next-title', `Heat ${h.next.heat} of ${h.numberOfHeats}`),
      list,
      el('div', 'dk-next-hint', 'Racers, please come to the track'),
    );
  };

  const draw = (h: KioskHeat, reveal: boolean): void => {
    const gen = ++animation;
    titleEl.textContent = title(h);
    status.textContent = h.nowRacing ? (h.current ? 'Racing' : 'Results') : 'Paused';
    status.classList.toggle('dk-paused', !h.nowRacing);
    trouble.hidden = !(h.timerTrouble && h.nowRacing);
    simulated.hidden = !h.simulatedTimer;
    root.dataset['heat'] = heatKey(h);
    root.dataset['complete'] = String(h.complete);

    const lanes = allLanes(h);
    board.style.setProperty('--dk-lanes', String(Math.max(1, lanes.length)));
    board.replaceChildren(...lanes.map((e) => laneRow(h, e)));
    drawUpNext(h);

    const withResults = h.lanes.filter((l) => l.place !== null || l.time !== '');
    if (withResults.length === 0) return;
    const byPlace = [...h.lanes].filter((l) => l.place !== null).sort((a, b) => (b.place ?? 0) - (a.place ?? 0));
    if (!reveal) {
      for (const l of byPlace) board.querySelector(`[data-lane="${l.lane}"]`)?.classList.add('dk-finished', ...(l.place === 1 ? ['dk-winner'] : []));
      for (const r of board.querySelectorAll('[data-lane]')) r.classList.add('dk-shown');
      return;
    }
    // Times appear together, then places from last to first
    for (const r of board.querySelectorAll('[data-lane]')) r.classList.add('dk-shown');
    void (async () => {
      for (const l of byPlace) {
        await sleep(PLACE_STAGGER_MS);
        if (gen !== animation) return;
        const row = board.querySelector(`[data-lane="${l.lane}"]`);
        row?.classList.add('dk-finished');
        if (l.place === 1) row?.classList.add('dk-winner');
      }
    })();
  };

  const show = (h: KioskHeat): void => {
    const key = heatKey(h);
    const reveal = h.complete && !revealed.has(key);
    if (h.complete) revealed.add(key);
    shown = h;
    draw(h, reveal);
  };

  const load = async (): Promise<void> => {
    if (Date.now() < lingerUntil) return;
    const current = await getJson<KioskHeat>('api/kiosk/heat');
    if (!current) return;
    if (shown && heatKey(shown) !== heatKey(current) && shown.roundid !== 0) {
      // The heat on screen is over: show how it ended before moving on
      const finished = await getJson<KioskHeat>(`api/kiosk/heat?roundid=${shown.roundid}&heat=${shown.heat}`);
      if (finished?.complete && !revealed.has(heatKey(finished))) {
        show(finished);
        lingerUntil = Date.now() + LINGER_MS;
        await sleep(LINGER_MS);
        lingerUntil = 0;
        const next = await getJson<KioskHeat>('api/kiosk/heat');
        if (next) show(next);
        return;
      }
    }
    if (shown && heatKey(shown) === heatKey(current)
      && JSON.stringify(shown) === JSON.stringify(current)) return;
    show(current);
  };

  const stop = refresher(env.live, load, 3000);
  return () => {
    ++animation;
    stop();
  };
};
