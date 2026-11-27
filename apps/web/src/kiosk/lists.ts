// The list displays: On Deck (the heats coming up), Results by Racer (every
// racer's heat times, a page at a time) and Results (places revealed from
// the bottom up, for the standings the dashboard chose).

import type { OndeckChartEntry, OndeckResponse, RacerResultsResponse, StandingsResponse, StandingsRow } from '../types.ts';
import type { Display, KioskHeat } from './common.ts';
import { banner, el, getJson, numberParam, refresher, sleep } from './common.ts';

/** How many cards fit: the board's height over a card's, at least one. */
function fitCount(container: HTMLElement, itemHeightPx: number): number {
  return Math.max(1, Math.floor(container.clientHeight / itemHeightPx));
}

export const ondeckDisplay: Display = (root, _params, env) => {
  root.className = 'dk-display dk-ondeck';
  const head = banner('Up Next');
  const board = el('div', 'dk-heats');
  root.append(head, board);

  const load = async (): Promise<void> => {
    const [data, current] = await Promise.all([
      getJson<OndeckResponse>('api/ondeck'),
      getJson<KioskHeat>('api/kiosk/heat'),
    ]);
    if (!data || !current) return;
    // Heats in running order, each with its lanes
    const heats: { roundid: number; heat: number; entries: OndeckChartEntry[] }[] = [];
    for (const e of data.chart) {
      const last = heats[heats.length - 1];
      if (last && last.roundid === Number(e.roundid) && last.heat === e.heat) last.entries.push(e);
      else heats.push({ roundid: Number(e.roundid), heat: e.heat, entries: [e] });
    }
    let start = heats.findIndex((h) => h.roundid === current.roundid && h.heat === current.heat);
    if (start < 0) start = heats.findIndex((h) => h.entries.some((e) => !e.result));
    if (start < 0) {
      board.replaceChildren(el('div', 'dk-message', heats.length ? 'All heats have been run.' : 'No heats scheduled yet.'));
      return;
    }
    const fits = fitCount(board, 70 * Math.max(2, data.laneCount) + 90);
    board.replaceChildren(...heats.slice(start, start + Math.max(2, fits)).map((h, i) => {
      const card = el('section', `dk-heat${i === 0 ? ' dk-current' : ''}`);
      const label = el('div', 'dk-heat-label', `Heat ${h.heat}`);
      label.appendChild(el('span', 'dk-heat-state', i === 0 ? (current.nowRacing ? 'Racing now' : 'Up first') : i === 1 ? 'Next' : ''));
      card.appendChild(label);
      for (const e of h.entries) {
        const row = el('div', 'dk-heat-row');
        row.append(el('span', 'dk-lane-num', e.lane), el('span', 'dk-carno', e.carnumber), el('span', 'dk-name', e.name));
        card.appendChild(row);
      }
      return card;
    }));
  };
  return refresher(env.live, load, 5000, (a) => /^(heat|result|schedule|racer|timer)/.test(a) || a === '');
};

export const resultsByRacerDisplay: Display = (root, _params, env) => {
  root.className = 'dk-display dk-results';
  const head = banner('Racer Times');
  const board = el('div', 'dk-result-grid');
  const pager = el('div', 'dk-pager');
  root.append(head, board, pager);
  let data: RacerResultsResponse | null = null;
  let page = 0;

  const draw = (): void => {
    if (!data) return;
    const racers = data.racers.filter((r) => r.heats.length > 0);
    if (racers.length === 0) {
      board.replaceChildren(el('div', 'dk-message', 'No results yet.'));
      pager.textContent = '';
      return;
    }
    const perPage = Math.max(1, Math.floor(board.clientWidth / 360)) * Math.max(1, Math.floor(board.clientHeight / 230));
    const pages = Math.ceil(racers.length / perPage);
    page %= pages;
    board.replaceChildren(...racers.slice(page * perPage, (page + 1) * perPage).map((r) => {
      const card = el('section', 'dk-result-card');
      const top = el('div', 'dk-result-head');
      top.append(el('span', 'dk-carno', r.carnumber), el('span', 'dk-name', r.name));
      card.appendChild(top);
      if (r.carname) card.appendChild(el('div', 'dk-carname', r.carname));
      const times = el('div', 'dk-result-times');
      for (const h of r.heats) {
        const t = el('span', 'dk-result-time', data!.usePoints ? `#${h.finishplace ?? '–'}` : h.finishtime || '–');
        t.title = `Heat ${h.heat}, lane ${h.lane}`;
        times.appendChild(t);
      }
      card.appendChild(times);
      return card;
    }));
    pager.textContent = pages > 1 ? `Page ${page + 1} of ${pages}` : '';
  };

  const stopLoad = refresher(env.live, async () => {
    data = await getJson<RacerResultsResponse>('api/racer-results');
    draw();
  }, 15000, (a) => /^(result|heat|timer|racer)/.test(a));
  const turn = setInterval(() => { ++page; draw(); }, 10000);
  return () => {
    stopLoad();
    clearInterval(turn);
  };
};

export const standingsDisplay: Display = (root, params, env) => {
  root.className = 'dk-display dk-standings';
  const head = banner('Results');
  const list = el('div', 'dk-standings-list');
  root.append(head, list);
  let shownKey = '';
  let gen = 0;

  const chooseKey = (data: StandingsResponse): string => {
    const classid = numberParam(params, 'classid');
    const rankid = numberParam(params, 'rankid');
    const entry = params['catalog-entry'] as { key?: unknown } | undefined;
    const wanted = typeof params['key'] === 'string' ? params['key']
      : classid !== undefined ? data.classKeys[String(classid)]
        : rankid !== undefined ? data.rankKeys[String(rankid)]
          : typeof entry?.key === 'string' ? entry.key : undefined;
    if (data.catalog.some((c) => c.key === wanted)) return wanted!;
    // Asked for a group whose racing isn't finished: say so rather than show another
    const asked = typeof params['key'] === 'string' || classid !== undefined || rankid !== undefined || entry !== undefined;
    return asked ? '' : data.catalog[0]?.key ?? '';
  };

  const row = (r: StandingsRow, key: string, usePoints: boolean): HTMLElement => {
    const place = Number(r.places[key]);
    const e = el('div', `dk-standing${place === 1 ? ' dk-winner' : ''}`);
    e.append(el('div', 'dk-place', Number.isFinite(place) ? place : ''), el('div', 'dk-carno', r.carnumber));
    const who = el('div', 'dk-racer');
    who.appendChild(el('div', 'dk-name', r.name));
    const sub = [r.carname, r.className].filter(Boolean).join(' · ');
    if (sub) who.appendChild(el('div', 'dk-carname', sub));
    e.append(who, el('div', 'dk-time', usePoints ? r.avg : r.avg));
    return e;
  };

  const load = async (): Promise<void> => {
    const data = await getJson<StandingsResponse>('api/standings');
    if (!data) return;
    const key = chooseKey(data);
    const entry = data.catalog.find((c) => c.key === key);
    head.querySelector('.dk-banner-title')!.textContent = entry ? `${entry.name} Results` : 'Results';
    if (!entry) {
      shownKey = '';
      list.replaceChildren(el('div', 'dk-message', data.catalog.length
        ? 'These results will appear once this group has finished racing.' : 'No results yet.'));
      return;
    }
    const rows = data.rows.filter((r) => Object.hasOwn(r.places, key))
      .sort((a, b) => (Number(a.places[key]) || 9999) - (Number(b.places[key]) || 9999));
    const reveal = key !== shownKey;
    shownKey = key;
    const mine = ++gen;
    list.replaceChildren(...rows.map((r) => {
      const e = row(r, key, data.usePoints);
      if (reveal) e.classList.add('dk-hidden-row');
      return e;
    }));
    if (!reveal) return;
    // Last place first, so the winner comes last
    const items = [...list.children] as HTMLElement[];
    for (let i = items.length - 1; i >= 0; --i) {
      await sleep(i === items.length - 1 ? 300 : 1200);
      if (mine !== gen) return;
      items[i]!.classList.remove('dk-hidden-row');
      items[i]!.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  };
  return refresher(env.live, load, 20000, (a) => /^(result|heat|award|standings)/.test(a));
};
