// Typed domain logic and repository for timer state, flags/assignments,
// remote start, timer logging, and timer-test helpers.

import { logEvent } from './race-events.ts';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sep } from 'node:path';
import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { TIMER_TEST_ROUNDID } from '../db/types.ts';
import { JsonFloat } from '../http/derbynet-json.ts';
import { recordAction, toIntOrZero } from './racers.ts';
import { getRunningRound, setCurrentHeat } from './racing.ts';

export const TIMER_NOT_CONNECTED = 1;  // No recent contact from an authenticated timer
export const TIMER_CONNECTED = 2;      // Connected, not doing anything right now
export const TIMER_STAGING = 3;        // A HEAT-READY message was sent
export const TIMER_RUNNING = 4;        // STARTED received, FINISHED not yet
export const TIMER_UNHEALTHY = 5;      // Persistent malfunction; clears on a good heartbeat
export const TIMER_SEARCHING = 6;      // Timer software made contact; timer not identified
export const TIMER_UNCONFIRMED = 7;    // Timer identified only by the user's claim

function defaultNow(): number {
  return Math.floor(Date.now() / 1000);
}

/** explode('+', $raw, 4) */
function explode4(raw: string): string[] {
  const parts = raw.split('+');
  return parts.length <= 4 ? parts : [...parts.slice(0, 3), parts.slice(3).join('+')];
}

export class TimerState {
  readonly #db: TypedDb;
  readonly #settings: Settings;
  readonly #now: () => number;
  #state: number | string = TIMER_NOT_CONNECTED;
  #lastContact: number | string = 0;
  #malfunctionExpiration = '';
  #malfunctionMessage = '';

  /** The state from the race's settings; call write() after changing it. */
  static async load(db: TypedDb, given?: Settings, now: () => number = defaultNow): Promise<TimerState> {
    const ts = new TimerState(db, given ?? await Settings.load(db), now);
    // Not heard from in a minute: no longer connected
    const lcNum = Number(ts.#lastContact);
    if (ts.#lastContact !== '' && Number.isFinite(lcNum) && lcNum >= 0 && lcNum + 60 < ts.#now()) {
      const timedOut = Number(ts.#state) !== TIMER_NOT_CONNECTED;
      ts.#state = TIMER_NOT_CONNECTED;
      if (timedOut) {
        await ts.write(false);
        await recordAction(db, { action: 'timer.*overdue' });
        await logEvent(db, 'Lost contact with the timer');
      }
    }
    return ts;
  }

  private constructor(db: TypedDb, settings: Settings, now: () => number) {
    this.#db = db;
    this.#settings = settings;
    this.#now = now;

    const raw = settings.get('timer_state');
    if (raw !== undefined && raw !== '') {
      const cooked = explode4(raw);
      while (cooked.length < 4) {
        cooked.push(cooked.length === 1 ? '0' : '');
      }
      this.#state = cooked[0];
      this.#lastContact = cooked[1];
      this.#malfunctionExpiration = cooked[2];
      this.#malfunctionMessage = cooked[3];
    }

    const nowSec = this.#now();
    if (
      this.#malfunctionExpiration !== ''
      && Number(this.#malfunctionExpiration) !== 0
      && Number(this.#malfunctionExpiration) <= nowSec
    ) {
      this.#malfunctionExpiration = '';
      this.#malfunctionMessage = '';
    }
  }

  state(): number | string {
    return this.#state;
  }

  lastContact(): number | string {
    return this.#lastContact;
  }

  secondsSinceLastContact(): number {
    const lc = Number(this.#lastContact);
    return lc < 0 ? 0 : this.#now() - lc;
  }

  is(...states: number[]): boolean {
    const s = this.#state === '' ? Number.NaN : Number(this.#state);
    return states.includes(s);
  }

  unhealthy(): boolean {
    return this.is(TIMER_NOT_CONNECTED, TIMER_SEARCHING, TIMER_UNHEALTHY);
  }

  troubled(): boolean {
    return this.unhealthy() || this.#malfunctionExpiration !== '';
  }

  malfunction(): string {
    return this.#malfunctionMessage;
  }

  setMalfunction(durationSecs: number, message: string): void {
    this.#malfunctionExpiration = String(this.#now() + durationSecs);
    this.#malfunctionMessage = message;
  }

  setUnhealthy(message: string): void {
    this.#state = TIMER_UNHEALTHY;
    this.#malfunctionMessage = message;
  }

  toState(state: number): void {
    this.#state = state;
  }

  async write(renew: boolean): Promise<void> {
    if (renew && Number(this.#lastContact) >= 0) this.#lastContact = this.#now();
    await this.#settings.set(
      'timer_state',
      `${this.#state}+${this.#lastContact}+${this.#malfunctionExpiration}+${this.#malfunctionMessage}`,
    );
  }
}

/** decode_timer_flags($_POST): records the flags, ports and devices the timer reports. */
export async function decodeTimerFlags(db: TypedDb, post: Map<string, string>): Promise<void> {
  try {
    await db.run('DELETE FROM TimerSettings WHERE pending IS NULL');
    for (const [p, v] of post) {
      if (p.startsWith('flag-')) {
        const colon = v.indexOf(':');
        const type = colon < 0 ? v : v.slice(0, colon);
        const value = colon < 0 ? null : v.slice(colon + 1);
        await db.run(
          'INSERT INTO TimerSettings(kind, key, type, value) VALUES(:kind, :key, :type, :value)',
          { kind: 'flag', key: p.slice(5), type, value },
        );
      } else if (p.startsWith('desc-')) {
        await db.run(
          'UPDATE TimerSettings SET description = :desc WHERE kind = :kind AND key = :key',
          { kind: 'flag', key: p.slice(5), desc: v },
        );
      } else if (p === 'ports') {
        await db.run(
          'INSERT INTO TimerSettings(kind, key, value) VALUES(:kind, :key, :value)',
          { kind: 'ports', key: p, value: v },
        );
      } else if (p.startsWith('device-')) {
        await db.run(
          'INSERT INTO TimerSettings(kind, key, description) VALUES(:kind, :key, :desc)',
          { kind: 'device', key: p.slice(7), desc: v },
        );
      }
    }
  } catch {
    // PHP ignores database errors here (e.g. TimerSettings not created yet).
  }
}

/** send_timer_assignments(): pending flag/port/device choices for the timer (then cleared). */
export async function sendTimerAssignments(db: TypedDb): Promise<{
  'assign-flags'?: { flag: string; value: string }[];
  'assign-port'?: string;
  'assign-device'?: string;
  query?: true;
}> {
  const out: Awaited<ReturnType<typeof sendTimerAssignments>> = {};
  try {
    const rows = await db.all<{ kind: string; key: string | null; pending: string | null }>(
      'SELECT kind, key, pending FROM TimerSettings WHERE pending IS NOT NULL ORDER BY settingid',
    );
    for (const row of rows) {
      if (row.kind === 'flag') {
        (out['assign-flags'] ??= []).push({ flag: row.key ?? '', value: row.pending ?? '' });
      } else if (row.kind === 'ports') {
        out['assign-port'] = row.pending ?? '';
      } else if (row.kind === 'pending-device') {
        out['assign-device'] = row.pending ?? '';
      }
    }
    if (rows.length > 0) {
      await db.run('UPDATE TimerSettings SET pending = NULL');
      await db.run('DELETE FROM TimerSettings WHERE kind = :kind', { kind: 'pending-device' });
      out.query = true;
    }
  } catch {
    // PHP ignores database errors here (e.g. TimerSettings not created yet).
  }
  return out;
}

export async function setHasRemoteStart(db: TypedDb, v: boolean, now: () => number = defaultNow): Promise<void> {
  if (v) await (await Settings.load(db)).set('remote-start', now());
  else await db.run('DELETE FROM RaceInfo WHERE itemkey = :key', { key: 'remote-start' });
}

/** remote_start_pending(): reads and clears the "start the race" request. */
export async function remoteStartPending(settings: Settings): Promise<boolean> {
  const val = settings.boolean('remote-start-go');
  await settings.set('remote-start-go', 0);
  return val;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** date('Ymd-Hi-s') in local time. */
function phpDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/** set_timer_log_file(): picks a new server-side timer log file name. */
export async function setTimerLogFile(settings: Settings): Promise<string> {
  let logsDir = settings.string('logs-directory', '');
  if (logsDir !== '' && !isDir(logsDir)) {
    await settings.set('logs-directory', '');
    logsDir = '';
  }
  if (logsDir === '') logsDir = tmpdir();
  // PHP's check here is `!substr(...) !== SEP`, which is always true, so a
  // separator is always appended, which is harmless.
  logsDir = logsDir + sep;
  const newLog = `${logsDir}timer-${phpDate(new Date())}.log`;
  await settings.set('timer-log', newLog);
  return newLog;
}

export function hasRemoteStart(settings: Settings, now: () => number = defaultNow): boolean {
  const raw = settings.get('remote-start');
  const ts = raw === undefined || raw === '' ? 0 : Number(raw);
  return (Number.isFinite(ts) ? ts : 0) + 60 >= now();
}

function expandTimerStateStatus(ts: TimerState): [string, string] {
  if (ts.is(TIMER_NOT_CONNECTED)) return ['NOT CONNECTED', 'img/status/not_connected.png'];
  if (ts.is(TIMER_SEARCHING)) return ['Scanning for timer', 'img/status/unknown.png'];
  if (ts.troubled()) return [ts.malfunction(), 'img/status/trouble.png'];
  if (ts.is(TIMER_CONNECTED)) return [`CONNECTED (${ts.secondsSinceLastContact()} sec.)`, 'img/status/ok.png'];
  if (ts.is(TIMER_STAGING)) return ['Staging', 'img/status/ok.png'];
  if (ts.is(TIMER_RUNNING)) return ['Race running', 'img/status/ok.png'];
  if (ts.is(TIMER_UNHEALTHY)) return ['UNHEALTHY', 'img/status/trouble.png'];
  if (ts.is(TIMER_UNCONFIRMED)) return ['UNCONFIRMED', 'img/status/unknown.png'];
  return [`Unknown (${ts.state()})`, 'img/status/trouble.png'];
}

export async function jsonTimerState(
  db: TypedDb,
  given?: Settings,
  now: () => number = defaultNow,
): Promise<Record<string, unknown>> {
  const settings = given ?? await Settings.load(db);
  const ts = await TimerState.load(db, settings, now);
  const [msg, icon] = expandTimerStateStatus(ts);
  return {
    lanes: settings.integer('lane_count', 0),
    'last-contact': typeof ts.lastContact() === 'string' && /^\d+$/.test(String(ts.lastContact())) ? Number(ts.lastContact()) : ts.lastContact(),
    state: Number(ts.state()) || 0,
    icon,
    'remote-start': hasRemoteStart(settings, now),
    message: msg,
  };
}

export function jsonTimerDetails(settings: Settings): Record<string, unknown> {
  return {
    type: settings.string('timer-type', ''),
    human: settings.string('timer-human', ''),
    ident: settings.string('timer-ident', ''),
    options: settings.string('timer-options', ''),
  };
}

// --- inc/timer-test.inc ------------------------------------------------------

export async function timerTestStart(db: TypedDb, given?: Settings): Promise<void> {
  const settings = given ?? await Settings.load(db);
  const current = await getRunningRound(db, settings);
  const roundid = Number(current.roundid ?? -1);
  if (roundid >= 0) {
    await settings.set('tt-roundid', roundid);
    await settings.set('tt-heat', typeof current.heat === 'number' || typeof current.heat === 'string' ? current.heat : '');
  }
  const currentHeatNum = Number(current.heat ?? 0);
  const nextHeat = current.heat !== undefined && current.heat !== null && current.heat !== false && currentHeatNum > 0
    ? currentHeatNum + 1
    : 1;
  await setCurrentHeat(db, settings, TIMER_TEST_ROUNDID, nextHeat);
  await settings.set('NowRacingState', 1);
  await settings.set('refused-results', 0);
}

export async function timerTestEnd(db: TypedDb, given?: Settings): Promise<boolean> {
  const settings = given ?? await Settings.load(db);
  if (settings.integer('RoundID', -1) === TIMER_TEST_ROUNDID) {
    await setCurrentHeat(db, settings, settings.get('tt-roundid') ?? -1, settings.get('tt-heat') ?? -1);
    await settings.set('NowRacingState', 0);
    return true;
  }
  return false;
}

export async function timerTestUpdateLaneMask(
  db: TypedDb,
  mask: string | number,
  given?: Settings,
): Promise<void> {
  const settings = given ?? await Settings.load(db);
  const wasRunning = await timerTestEnd(db, settings);
  await settings.set('tt-mask', mask);
  if (wasRunning) await timerTestStart(db, settings);
}

export interface TimerTestResultEntry {
  lane: string;
  time?: JsonFloat;
  place?: string | number;
}

export interface TimerTestRecordedResults {
  heat: string | number;
  mask: string | number;
  results: TimerTestResultEntry[];
}

function parseFloatOrZero(v: string | number | undefined): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (v === undefined) return 0;
  const m = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(v);
  return m ? Number(m[0]) : 0;
}

export async function timerTestRecordedResults(db: TypedDb): Promise<TimerTestRecordedResults> {
  const result: TimerTestRecordedResults = { heat: 0, mask: 0, results: [] };
  const rawResults: Array<{ lane: string; time?: string; place?: string }> = [];
  for (const row of await db.all<{ itemkey: string; itemvalue: string | null }>(
    "SELECT itemkey, itemvalue FROM RaceInfo WHERE itemkey LIKE 'tt-%' ORDER BY raceinfoid",
  )) {
    const key = row.itemkey;
    const val = row.itemvalue ?? '';
    if (key === 'tt-results-heat') result.heat = val;
    else if (key === 'tt-mask') result.mask = val;
    else if (key.startsWith('tt-lane')) rawResults.push({ lane: key.slice(7), time: val });
    else if (key.startsWith('tt-place')) rawResults.push({ lane: key.slice(8), place: val });
  }
  rawResults.sort((a, b) => Math.sign(toIntOrZero(a.lane) - toIntOrZero(b.lane)));

  const merged: TimerTestResultEntry[] = [];
  const times: number[] = [];
  for (let i = 0; i < rawResults.length; ++i) {
    const cur = rawResults[i];
    if (i + 1 < rawResults.length && toIntOrZero(cur.lane) === toIntOrZero(rawResults[i + 1].lane)) {
      const next = rawResults[i + 1];
      if (next.time !== undefined) cur.time = next.time;
      if (next.place !== undefined) cur.place = next.place;
      i++;
    }
    const entry: TimerTestResultEntry = { lane: cur.lane };
    if (cur.time !== undefined) {
      const t = new JsonFloat(parseFloatOrZero(cur.time));
      entry.time = t;
      times.push(t.value);
    }
    if (cur.place !== undefined) entry.place = cur.place;
    merged.push(entry);
  }
  times.sort((a, b) => a - b);
  for (const r of merged) {
    if (r.place === undefined) {
      const t = r.time instanceof JsonFloat ? r.time.value : 0;
      const idx = times.findIndex((x) => x === t);
      r.place = 1 + (idx < 0 ? 0 : idx);  // array_search() === false counts as 0
    }
  }
  result.results = merged;
  return result;
}
