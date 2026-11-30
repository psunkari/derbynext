// Which race a request is for. The hosted version serves every race at
// /<slug>/...: the server takes the slug off the address, then handles the
// rest of it inside this context, so the race's database, settings, cookies
// and links follow from it. Locally there is no context and paths are as
// they always were.

import { AsyncLocalStorage } from 'node:async_hooks';

export type RaceStatus = 'pending' | 'approved' | 'declined' | 'closed';

export interface RaceContext {
  slug: string;
  /** Hosted: whether the site admin has approved the race (unknown: treat as approved). */
  status?: RaceStatus;
  /** Hosted: the race's own time zone (IANA name); none: the server's. */
  timeZone?: string;
  /** Hosted: the most racers the race may have. */
  maxRacers?: number;
  /** Hosted: the race's id, its folder on this server, and its media cap. */
  id?: number;
  folder?: string;
  maxMediaMb?: number;
}

/** Whether this is a time zone the server knows (an IANA name such as America/Chicago). */
export function validTimeZone(timeZone: string): boolean {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The time zones to offer (the server's list), with UTC. */
export function timeZoneNames(): string[] {
  const names = Intl.supportedValuesOf('timeZone');
  return names.includes('UTC') ? names : [...names, 'UTC'];
}

const current = new AsyncLocalStorage<RaceContext>();

/** A race's address: lower-case letters, digits and dashes, 3 to 40 long, not starting or ending with a dash. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

/** Addresses at the top of the site that are never races. */
export const RESERVED_SLUGS = new Set([
  'api', 'js', 'css', 'img', 'assets', 'fonts', 'print', 'admin', 'account', 'accounts', 'login', 'logout', 'signin',
  'signup', 'static', 'health', 'healthz', 'race', 'races', 'new', 'about', 'help', 'privacy', 'www', 'derbynext',
]);

export function currentRace(): RaceContext | undefined {
  return current.getStore();
}

export function withRace<T>(race: RaceContext, fn: () => T): T {
  return current.run(race, fn);
}

/** Where this race's pages start: "/<slug>/" hosted, "/" locally. */
export function basePath(): string {
  const race = current.getStore();
  return race ? `/${race.slug}/` : '/';
}

/** An address on this race's site, from one written from the top ("/checkin" → "/<slug>/checkin" when hosted). */
export function racePath(path: string): string {
  return basePath() + path.replace(/^\/+/, '');
}
