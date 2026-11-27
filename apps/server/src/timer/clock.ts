// The timer engine's clock: plain timeouts on the server. The /timer page
// swaps in a clock run by a Web Worker, because browsers slow a page's own
// timeouts to a crawl when its tab is in the background, and a worker's
// aren't slowed that way.

export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const clock: Clock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Use this clock from now on (the browser's worker clock). */
export function useClock(c: Clock): void {
  clock.setTimeout = c.setTimeout;
  clock.clearTimeout = c.clearTimeout;
}

export const sleep = (ms: number): Promise<void> => new Promise<void>((r) => { clock.setTimeout(r, ms); });
