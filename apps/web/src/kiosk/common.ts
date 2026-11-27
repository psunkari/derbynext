// Shared pieces for kiosk displays: element building, JSON fetching, the
// live change feed, and the types the kiosk API returns.

export type Params = Record<string, unknown>;

export interface KioskEnv {
  address: string;
  name: string;
  madlib: string;
  /** Four letters to type on the Screens page to add this screen */
  code?: string;
  live: Live;
}

/** A display draws into root and returns how to stop (timers, listeners). */
export type Display = (root: HTMLElement, params: Params, env: KioskEnv) => () => void;

export interface KioskLane {
  lane: number;
  racerid: number | null;
  carNumber: number | string | null;
  name: string;
  carName: string;
  subgroup: string | null;
  time: string;
  place: number | null;
  speed: string;
}

export interface KioskHeat {
  roundid: number;
  round: number;
  heat: number;
  className: string;
  numberOfHeats: number;
  nowRacing: boolean;
  usePoints: boolean;
  current: boolean;
  complete: boolean;
  laneCount: number;
  laneColors: string[];
  timerTrouble: boolean;
  simulatedTimer: boolean;
  lanes: KioskLane[];
  /** The round's next heat, or null after its last heat */
  next: { heat: number; lanes: KioskLane[] } | null;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string | number | null): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

export async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    return res.ok ? (await res.json()) as T : null;
  } catch {
    return null;
  }
}

/** The server gives picture addresses relative to the site's root ("photo/..."); kiosk pages may be deeper. */
export function siteUrl(u: string): string {
  return u && !/^(\/|[a-z]+:)/i.test(u) ? `/${u}` : u;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The server's change feed: which actions happened, as they happen. */
export class Live {
  #source: EventSource | null = null;
  #listeners = new Set<(action: string) => void>();
  connected = false;

  start(): void {
    if (this.#source) return;
    const source = new EventSource('_derbynext/changes');
    this.#source = source;
    source.addEventListener('open', () => { this.connected = true; });
    source.addEventListener('error', () => { this.connected = false; });
    source.addEventListener('change', (ev) => {
      let action = '';
      try {
        action = String((JSON.parse((ev as MessageEvent<string>).data) as { action?: unknown }).action ?? '');
      } catch {
        // a change we can't read is still a change
      }
      for (const fn of this.#listeners) fn(action);
    });
  }

  /** Calls fn on every change (fn gets the action's name); returns how to stop. */
  onChange(fn: (action: string) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
}

/**
 * Runs load now, on every change matching filter (coalesced), and every
 * intervalMs as a fallback; returns how to stop.
 */
export function refresher(live: Live, load: () => Promise<void>, intervalMs: number,
  filter: (action: string) => boolean = () => true): () => void {
  let running = false;
  let again = false;
  let stopped = false;
  const run = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await load();
    } finally {
      running = false;
      if (again && !stopped) {
        again = false;
        void run();
      }
    }
  };
  const off = live.onChange((a) => { if (filter(a)) void run(); });
  const timer = setInterval(() => void run(), intervalMs);
  void run();
  return () => {
    stopped = true;
    off();
    clearInterval(timer);
  };
}

/** A full-screen heading bar every display shares. */
export function banner(title: string, sub = ''): HTMLElement {
  const b = el('header', 'dk-banner');
  b.appendChild(el('div', 'dk-banner-title', title));
  if (sub) b.appendChild(el('div', 'dk-banner-sub', sub));
  return b;
}

export function numberParam(params: Params, key: string): number | undefined {
  const v = Number(params[key]);
  return Number.isFinite(v) && params[key] !== '' && params[key] !== null && params[key] !== undefined ? v : undefined;
}

export function classidsParam(params: Params): number[] {
  const raw = params['classids'];
  return Array.isArray(raw) ? raw.map(Number).filter(Number.isInteger) : [];
}
