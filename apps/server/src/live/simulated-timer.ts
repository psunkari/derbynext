// The simulated timer: when it's switched on in Settings, the server plays a
// timer itself, so a race can be run (or rehearsed, or demonstrated) without
// a track. It holds the same conversation a real timer's software does
// (timerConversation: HELLO, IDENTIFIED, HEARTBEAT, STARTED, FINISHED), so
// the rest of DerbyNext can't tell the difference, except that the race
// state says the timer is simulated so screens can show it.
//
// It steps aside when a real timer connects: as soon as timer software sends
// the server anything, the simulation turns itself off and says why.

import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { TIMER_NOT_CONNECTED, TimerState, setHasRemoteStart } from '../domain/timer.ts';
import { realTimerLastContact, timerConversation } from '../routes/timer-message.ts';
import type { TimerReply } from '../routes/timer-message.ts';

export const SIMULATED_TIMER_AGENT = 'DerbyNext simulated timer';
const TIMER_MESSAGE_PERMISSION = 4096;
const HEARTBEAT_MS = 2000;
/** A real timer that's said anything this recently is connected. */
const REAL_TIMER_RECENT_MS = 10_000;

export function realTimerConnectedRecently(now: number = Date.now()): boolean {
  const last = realTimerLastContact();
  return last > 0 && now - last < REAL_TIMER_RECENT_MS;
}
const TICK_MS = 250;

export interface SimulatedTimerOptions {
  /** auto: the gate drops by itself; remote: the Race Console's Start Heat does it */
  start: 'auto' | 'remote';
  /** Seconds a staged heat waits before the gate drops (auto) */
  delay: number;
  minTime: number;
  maxTime: number;
  /** Chances (0-1) of a car not finishing, and of a tie for first */
  dnfRate: number;
  tieRate: number;
}

export const DEFAULT_SIMULATED_TIMER: SimulatedTimerOptions = {
  start: 'auto', delay: 4, minTime: 2.9, maxTime: 3.6, dnfRate: 0, tieRate: 0,
};

const clamp = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** The options saved in the race's settings, with defaults for anything unset or odd. */
export function simulatedTimerOptions(settings: Settings): SimulatedTimerOptions {
  let saved: Record<string, unknown> = {};
  try {
    const v: unknown = JSON.parse(settings.string('simulated-timer-options', '{}'));
    if (v && typeof v === 'object') saved = v as Record<string, unknown>;
  } catch {
    // defaults
  }
  const d = DEFAULT_SIMULATED_TIMER;
  const minTime = clamp(saved['minTime'], 1, 9, d.minTime);
  return {
    start: saved['start'] === 'remote' ? 'remote' : 'auto',
    delay: clamp(saved['delay'], 0, 60, d.delay),
    minTime,
    maxTime: clamp(saved['maxTime'], minTime, 9.9, Math.max(minTime, d.maxTime)),
    dnfRate: clamp(saved['dnfRate'], 0, 1, d.dnfRate),
    tieRate: clamp(saved['tieRate'], 0, 1, d.tieRate),
  };
}

export function simulatedTimerEnabled(settings: Settings): boolean {
  return settings.boolean('simulated-timer');
}

/** A heat's times: lane number to seconds, or null for a car that didn't finish. */
export function raceTimes(lanes: number[], o: SimulatedTimerOptions, random: () => number = Math.random): Map<number, number | null> {
  const times = new Map<number, number | null>();
  for (const lane of lanes) {
    times.set(lane, random() < o.dnfRate ? null : Math.round((o.minTime + random() * (o.maxTime - o.minTime)) * 1000) / 1000);
  }
  const finished = [...times].filter((e): e is [number, number] => e[1] !== null).sort((a, b) => a[1] - b[1]);
  if (finished.length > 1 && random() < o.tieRate) times.set(finished[1]![0], finished[0]![1]);
  return times;
}

/** The FINISHED message's fields: lane<n>=time and place<n>=place; 9.999 and no place for a car that didn't finish. */
export function finishedFields(times: Map<number, number | null>): [string, string][] {
  const finished = [...times.values()].filter((t): t is number => t !== null);
  const fields: [string, string][] = [];
  for (const [lane, t] of [...times].sort((a, b) => a[0] - b[0])) {
    fields.push([`lane${lane}`, t === null ? '9.999' : t.toFixed(3)]);
    if (t !== null) fields.push([`place${lane}`, String(1 + finished.filter((x) => x < t).length)]);
  }
  return fields;
}

interface Race {
  db: TypedDb;
  settings: Settings;
  homedir: string | false | null;
}

interface Staged {
  roundid: string;
  heat: string;
  lanes: number[];
  stagedAt: number;
  startedAt?: number;
  times?: Map<number, number | null>;
}

/** Runs the simulation for whichever race the server has open, while it's switched on. */
export class SimulatedTimer {
  #openRace: () => Promise<Race | null>;
  #publish: (action: string) => void;
  #log: (line: string) => void;
  #timer: NodeJS.Timeout | null = null;
  #busy = false;
  #connected = false;
  #lastMessage = 0;
  #staged: Staged | null = null;
  #now: () => number;
  #random: () => number;

  constructor(openRace: () => Promise<Race | null>, publish: (action: string) => void,
    { log = () => {}, now = Date.now, random = Math.random }: {
      log?: (line: string) => void; now?: () => number; random?: () => number;
    } = {}) {
    this.#openRace = openRace;
    this.#publish = publish;
    this.#log = log;
    this.#now = now;
    this.#random = random;
  }

  start(): void {
    this.#timer ??= setInterval(() => void this.tick(), TICK_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async #send(race: Race, fields: [string, string][]): Promise<TimerReply> {
    const post = new Map<string, string>([['action', 'timer-message'], ...fields]);
    this.#lastMessage = this.#now();
    return timerConversation(race.db, race.settings, post, {
      permissions: TIMER_MESSAGE_PERMISSION, homedir: race.homedir, userAgent: SIMULATED_TIMER_AGENT, log: this.#log,
    });
  }

  /** Switched off (or a real timer took over): say the timer's gone. */
  async #disconnect(race: Race | null): Promise<void> {
    if (!this.#connected) return;
    this.#connected = false;
    this.#staged = null;
    if (race) {
      const state = await TimerState.load(race.db, race.settings);
      state.toState(TIMER_NOT_CONNECTED);
      await state.write(false);
      await setHasRemoteStart(race.db, false);
      await race.settings.set('timer_current', '');
      this.#publish('timer-message');
    }
  }

  /** One step: connect, keep in touch, stage, start and finish heats. */
  async tick(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const race = await this.#openRace();
      if (!race || !simulatedTimerEnabled(race.settings)) {
        await this.#disconnect(race);
        return;
      }
      const o = simulatedTimerOptions(race.settings);
      const remote = o.start === 'remote' ? 'YES' : 'NO';
      const now = this.#now();
      if (realTimerConnectedRecently(now)) {
        // Real timer software is talking to the server: it wins
        await race.settings.set('simulated-timer', 0);
        await race.settings.set('simulated-timer-off-reason', 'Turned off because a real timer connected.');
        this.#log('simulated timer: a real timer connected; turned off');
        this.#connected = false;
        this.#staged = null;
        this.#publish('timer-message');
        return;
      }

      if (!this.#connected) {
        this.#staged = null;
        await this.#send(race, [['message', 'HELLO'], ['interface', 'simulated'], ['remote-start', remote]]);
        this.#react(await this.#send(race, [
          ['message', 'IDENTIFIED'], ['lane_count', String(race.settings.laneCount())],
          ['timer', 'SimulatedTimer'], ['human', 'Simulated timer (DerbyNext)'], ['ident', 'Simulated'],
          ['confirmed', '1'], ['remote-start', remote],
        ]));
        this.#connected = true;
        this.#publish('timer-message');
        return;
      }

      const s = this.#staged;
      if (s?.startedAt !== undefined && s.times) {
        const finished = [...s.times.values()].filter((t): t is number => t !== null);
        const allDone = finished.length === s.times.size;
        const after = (allDone && finished.length ? Math.max(...finished) : o.maxTime + 2) * 1000;
        if (now - s.startedAt >= after) {
          this.#staged = null;
          this.#log(`simulated timer: heat ${s.roundid}#${s.heat} finished`);
          this.#react(await this.#send(race, [
            ['message', 'FINISHED'], ['roundid', s.roundid], ['heat', s.heat], ['remote-start', remote],
            ...finishedFields(s.times),
          ]));
          this.#publish('timer-message');
        }
        return;
      }
      if (s && o.start === 'auto' && now - s.stagedAt >= o.delay * 1000) {
        await this.#startHeat(race, s, remote);
        return;
      }
      // Waiting for the Start Heat button: listen more often
      const every = s && o.start === 'remote' ? 500 : HEARTBEAT_MS;
      if (now - this.#lastMessage >= every) {
        const reply = await this.#send(race, [['message', 'HEARTBEAT'], ['confirmed', '1'], ['remote-start', remote]]);
        this.#react(reply);
        if (this.#staged && this.#staged.startedAt === undefined && reply['remote-start']) {
          await this.#startHeat(race, this.#staged, remote);
        }
      }
    } catch (err) {
      this.#log(`simulated timer: ${(err as Error).message}`);
    } finally {
      this.#busy = false;
    }
  }

  async #startHeat(race: Race, s: Staged, remote: string): Promise<void> {
    const o = simulatedTimerOptions(race.settings);
    s.startedAt = this.#now();
    s.times = raceTimes(s.lanes, o, this.#random);
    this.#log(`simulated timer: heat ${s.roundid}#${s.heat} started`);
    this.#react(await this.#send(race, [['message', 'STARTED'], ['remote-start', remote]]));
    this.#publish('timer-message');
  }

  /** Acts on the server's reply: a heat to stage, or one to abandon. Returns whether anything changed. */
  #react(reply: TimerReply): boolean {
    let changed = false;
    if (reply.abort && this.#staged) {
      this.#log('simulated timer: heat abandoned');
      this.#staged = null;
      changed = true;
    }
    const ready = reply['heat-ready'];
    if (ready) {
      const mask = ready['lane-mask'];
      const lanes = Array.from({ length: ready.lanes }, (_, i) => i + 1).filter((l) => (mask & (1 << (l - 1))) !== 0);
      const roundid = String(ready.roundid);
      const heat = String(ready.heat);
      if (this.#staged?.roundid !== roundid || this.#staged?.heat !== heat) {
        this.#staged = { roundid, heat, lanes, stagedAt: this.#now() };
        this.#log(`simulated timer: heat ${roundid}#${heat} staged`);
      }
      changed = true;
    }
    if (changed) this.#publish('timer-message');
    return changed;
  }
}
