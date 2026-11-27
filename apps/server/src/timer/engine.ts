// Driving a track timer from its profile: events, the racing state machine,
// detectors, heat results and the device itself. A port of the engine in
// DerbyNet's Java timer software (TimerDeviceWithProfile, StateMachine,
// ProfileDetector, TimerResult), which its browser timer also followed.

import type { TimerFlags } from './flags.ts';
import { clock } from './clock.ts';
import { COMMAND_DRAIN_MS, LostConnection } from './line-port.ts';
import type { LinePort } from './line-port.ts';
import type { Profile, ProfileMatcher } from './profiles.ts';

export type TimerEventName =
  | 'PREPARE_HEAT_RECEIVED' | 'ABORT_HEAT_RECEIVED'
  | 'GATE_OPEN' | 'GATE_CLOSED' | 'GET_SET' | 'RACE_STARTED' | 'RACE_FINISHED'
  | 'LANE_RESULT' | 'PARTIAL_LANE_RESULT_LANE_NUM' | 'PARTIAL_LANE_RESULT_TIME'
  | 'OVERDUE' | 'GIVING_UP' | 'LANE_COUNT' | 'GATE_WATCHER_NOT_SUPPORTED' | 'FASTTRACK_NO_LASER_RESET';

export type EventArgs = (string | undefined)[];
export type EventHandler = (event: TimerEventName, args: EventArgs) => void | Promise<void>;

/**
 * The timer's events, handled one at a time in the order sent. A delayed
 * event replaces one of the same name still waiting.
 */
export class TimerEvents {
  readonly #handlers: EventHandler[] = [];
  readonly #queue: [TimerEventName, EventArgs][] = [];
  readonly #delayed = new Map<string, unknown>();
  #running = false;
  #stopped = false;
  onError: (err: unknown) => void = () => {};

  register(handler: EventHandler): void { this.#handlers.push(handler); }

  send(event: TimerEventName, args: EventArgs = []): void {
    if (this.#stopped) return;
    this.#queue.push([event, args]);
    if (!this.#running) queueMicrotask(() => void this.#run());
  }

  sendAfterMs(ms: number, event: TimerEventName, args: EventArgs = []): void {
    clock.clearTimeout(this.#delayed.get(event));
    this.#delayed.set(event, clock.setTimeout(() => {
      this.#delayed.delete(event);
      this.send(event, args);
    }, Math.max(0, ms)));
  }

  /** Handles the event now, from inside another event's handling. */
  async sendImmediately(event: TimerEventName, args: EventArgs = []): Promise<void> {
    await this.#dispatch(event, args);
  }

  /** Waits for the queued events to be handled (for tests). */
  async settle(): Promise<void> {
    while (this.#running || this.#queue.length > 0) await new Promise((r) => setTimeout(r, 0));
  }

  stop(): void {
    this.#stopped = true;
    for (const t of this.#delayed.values()) clock.clearTimeout(t);
    this.#delayed.clear();
    this.#queue.length = 0;
  }

  async #run(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      while (this.#queue.length > 0 && !this.#stopped) {
        const [event, args] = this.#queue.shift()!;
        await this.#dispatch(event, args);
      }
    } finally {
      this.#running = false;
    }
  }

  async #dispatch(event: TimerEventName, args: EventArgs): Promise<void> {
    for (const h of this.#handlers) {
      try {
        await h(event, args);
      } catch (err) {
        this.onError(err);
      }
    }
  }
}

export type RacingStateName = 'IDLE' | 'MARK' | 'SET' | 'RUNNING';

/** Whether cars are being staged, the gate is set, or a heat is running. */
export class StateMachine {
  state: RacingStateName = 'IDLE';
  #gateStateIsKnowable: boolean;
  #firstGateChangeMs = 0;
  #gateBelievedClosed = false;
  readonly #events: TimerEvents;
  readonly #flags: TimerFlags;
  readonly #log: (line: string) => void;

  constructor(gateStateIsKnowable: boolean, events: TimerEvents, flags: TimerFlags, log: (line: string) => void) {
    this.#gateStateIsKnowable = gateStateIsKnowable;
    this.#events = events;
    this.#flags = flags;
    this.#log = log;
  }

  get gateStateIsKnowable(): boolean {
    return this.#gateStateIsKnowable && !this.#flags.bool('no-gate-watcher');
  }

  setGateStateNotKnowable(): void { this.#gateStateIsKnowable = false; }

  // Issue #35: a change in the gate counts only once it has lasted min-gate-time
  #gateEventMarksAChange(saysClosed: boolean): boolean {
    if (saysClosed === this.#gateBelievedClosed) {
      this.#firstGateChangeMs = 0;
    } else {
      const now = Date.now();
      if (this.#firstGateChangeMs === 0) {
        this.#firstGateChangeMs = now;
      } else if (now - this.#firstGateChangeMs > this.#flags.num('min-gate-time')) {
        this.#gateBelievedClosed = saysClosed;
        this.#firstGateChangeMs = 0;
        return true;
      }
    }
    return false;
  }

  onEvent(e: TimerEventName): void {
    const initial = this.state;
    const knowable = this.gateStateIsKnowable;
    switch (this.state) {
      case 'IDLE':
        if (e === 'PREPARE_HEAT_RECEIVED') {
          this.state = 'MARK';
          this.#gateBelievedClosed = false;
          // Issue 270: with no way to see the gate, take it as closed
          if (!knowable) this.#events.sendAfterMs(500, 'GATE_CLOSED');
        }
        break;
      case 'MARK':
        if (e === 'GATE_CLOSED') {
          if (this.#gateEventMarksAChange(true)) {
            this.#events.send('GET_SET');
            this.state = 'SET';
          }
        } else if (e === 'GATE_OPEN') this.#gateEventMarksAChange(false);
        else if (e === 'ABORT_HEAT_RECEIVED') this.state = 'IDLE';
        else if (e === 'RACE_FINISHED' && !knowable) this.state = 'IDLE';
        else if (e === 'RACE_FINISHED' || e === 'GIVING_UP') this.state = this.#unexpected(e, 'IDLE');
        break;
      case 'SET':
        if (e === 'ABORT_HEAT_RECEIVED') this.state = 'IDLE';
        else if (e === 'GATE_OPEN') {
          if (this.#gateEventMarksAChange(false)) this.#events.send('RACE_STARTED');
        } else if (e === 'GATE_CLOSED') this.#gateEventMarksAChange(true);
        else if (e === 'RACE_STARTED') this.state = 'RUNNING';
        else if (e === 'RACE_FINISHED' && !knowable) this.state = 'IDLE';
        else if (e === 'RACE_FINISHED' || e === 'GIVING_UP') this.state = this.#unexpected(e, 'IDLE');
        break;
      case 'RUNNING':
        if (e === 'RACE_FINISHED' || e === 'ABORT_HEAT_RECEIVED') this.state = 'IDLE';
        else if (e === 'PREPARE_HEAT_RECEIVED') this.state = this.#unexpected(e, 'MARK');
        // Overdue results: back to MARK; if the gate's closed, on to SET
        else if (e === 'GIVING_UP') this.state = 'MARK';
        break;
    }
    if (initial !== this.state) this.#log(`${initial} >--${e}--> ${this.state}`);
  }

  #unexpected(e: TimerEventName, next: RacingStateName): RacingStateName {
    this.#log(`Unexpected: ${this.state} >--${e}--> ${next}`);
    return next;
  }
}

/** A matcher from the profile: a line that matches sends its event, and the match is cut from the line. */
export class Detector {
  readonly #regex: RegExp;
  readonly #matcher: ProfileMatcher;
  readonly #internal: Detector[];
  readonly #events: TimerEvents;
  /** 0: always active; otherwise active until this time */
  #activeUntil: number;

  constructor(matcher: ProfileMatcher, events: TimerEvents, active = true) {
    this.#matcher = matcher;
    this.#regex = new RegExp(matcher.pattern);
    this.#events = events;
    this.#internal = (matcher.internal_detectors ?? []).map((m) => new Detector(m, events));
    this.#activeUntil = active ? 0 : -1;
  }

  activateFor(ms: number): void { this.#activeUntil = Date.now() + ms; }

  apply(line: string): string {
    if (!(this.#activeUntil === 0 || Date.now() <= this.#activeUntil)) return line;
    const m = this.#regex.exec(line);
    if (!m) return line;
    // Internal detectors pick apart the match
    let s = m[0];
    let more = true;
    while (more) {
      more = false;
      for (const d of this.#internal) {
        const rest = d.apply(s);
        if (rest !== s) {
          s = rest;
          more = true;
          break;
        }
      }
    }
    if (this.#matcher.event) this.#events.send(this.#matcher.event, (this.#matcher.args ?? []).map((i) => m[i]));
    return line.slice(0, m.index) + line.slice(m.index + m[0].length);
  }
}

export interface LaneResult {
  /** Seconds, as the timer gave them (e.g. "2.3456"); "" for no time */
  time: string;
  /** 1 for first place; 0 when the timer doesn't say */
  place: number;
}

/** A heat's results as they come in: null for a lane without a car. */
export class HeatResult {
  #mask: number;
  readonly lanes: (LaneResult | null)[];

  constructor(lanemask: number) {
    this.#mask = lanemask;
    const count = 32 - Math.clz32(lanemask);
    this.lanes = Array.from({ length: count }, (_, i) => (lanemask & (1 << i)) !== 0 ? { time: '', place: 0 } : null);
  }

  /** lane is 1-based; lane 0 (NewBold's DNF report) just counts one more lane done. */
  setLane(lane: number, time: string, place = 0): void {
    if (lane === 0) {
      this.#mask &= ~(this.#mask & -this.#mask);
      return;
    }
    const i = lane - 1;
    if (i >= 0 && i < this.lanes.length) {
      const r = this.lanes[i];
      if (r) {
        r.time = time;
        r.place = place;
      }
      this.#mask &= ~(1 << i);
    }
  }

  get isFilled(): boolean { return this.#mask === 0; }
}

/** "0.000" (no time) as "9.999": a car that didn't finish. */
export function zeroesToNines(time: string): string {
  return /^0\.0+$/.test(time) ? time.replace(/0/g, '9') : time;
}

/** Times from a timer that counts in other units (Super Timer II: 1/10000s) as seconds. */
export function scaledTime(time: string, scale: number): string {
  if (scale === 1) return time;
  const n = Number.parseFloat(time);
  return Number.isFinite(n) ? (n / scale).toFixed(4) : time;
}

/** A command with a number added in at a bit offset, as nbytes characters, most significant first. */
export function embeddedFieldCommand(command: number, offset: number, nbytes: number, arg: number): string {
  let value = BigInt(command) + (BigInt(arg) << BigInt(offset));
  const bytes: number[] = [];
  for (let i = 0; i < nbytes; ++i) {
    bytes.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  return String.fromCharCode(...bytes);
}

const PRE_PROBE_SETTLE_MS = 2000;
const PROBE_RESPONSE_MS = 500;
const POLL_RESPONSE_DEADLINE_MS = 100;
const GIVE_UP_AFTER_OVERDUE_MS = 1000;

export interface FinishedHeat {
  roundid: number;
  heat: number;
  lanes: (LaneResult | null)[];
}

/** A timer, driven by its profile over a LinePort. */
export class TimerDevice {
  readonly profile: Profile;
  readonly port: LinePort;
  readonly events: TimerEvents;
  readonly flags: TimerFlags;
  /** What the timer said when probed (its model and version, often) */
  identifier = '';
  detectedLaneCount = 0;
  readonly sm: StateMachine;
  readonly #log: (line: string) => void;
  #gateWatchDetectors: Detector[] = [];
  #roundid = 0;
  #heat = 0;
  #lanemask = 0;
  #result: HeatResult | null = null;
  #lastFinishTime = 0;
  #overdueTime = 0;
  #partialLane: string | undefined;
  #fasttrackLaserReset = true;
  /** Port work (polls, lane masking, event commands) one at a time */
  #busy: Promise<unknown> = Promise.resolve();
  /** Heard when a heat starts or finishes */
  onRaceStarted: () => void = () => {};
  onRaceFinished: (heat: FinishedHeat) => void = () => {};

  constructor(port: LinePort, profile: Profile, flags: TimerFlags, events: TimerEvents, log: (line: string) => void) {
    this.port = port;
    this.flags = flags;
    this.events = events;
    this.#log = log;
    this.profile = adjustedProfile(profile, flags);
    port.eol = this.profile.options.eol ?? '';
    this.sm = new StateMachine(this.profile.options.gate_state_is_knowable, events, flags, log);
  }

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#busy.then(fn, fn);
    this.#busy = run.catch(() => {});
    return run;
  }

  /** Asks the timer to identify itself; false if it's not this kind of timer. */
  async probe(): Promise<boolean> {
    const prober = this.profile.prober;
    if (!prober) return true;
    if (prober.pre_probe) {
      await this.port.writeCommands(prober.pre_probe);
      await this.port.drain(PRE_PROBE_SETTLE_MS);
    }
    const deadline = Date.now() + PROBE_RESPONSE_MS;
    await this.port.write(prober.probe);
    let i = 0;
    let re = new RegExp(prober.responses[i]!);
    let s: string | null;
    while ((s = await this.port.next(deadline)) !== null) {
      if (re.test(s)) {
        if (++i >= prober.responses.length) {
          this.identifier = s.replaceAll('\u001b', '');
          return true;
        }
        re = new RegExp(prober.responses[i]!);
      }
    }
    return false;
  }

  /** Sets the timer up after it's been recognized; then events and polls drive it. */
  async setUp(): Promise<void> {
    this.events.register((event, args) => this.#onEvent(event, args));
    for (const m of this.profile.matchers ?? []) this.port.detectors.push(new Detector(m, this.events));
    for (const m of this.profile.gate_watcher?.matchers ?? []) {
      const d = new Detector(m, this.events, false);
      this.#gateWatchDetectors.push(d);
      this.port.detectors.push(d);
    }
    await this.port.writeCommands(this.profile.setup);
    for (const query of this.profile.setup_queries ?? []) {
      for (const m of query.matchers) {
        const d = new Detector(m, this.events, false);
        d.activateFor(COMMAND_DRAIN_MS);
        this.port.detectors.push(d);
      }
      await this.port.write(query.command);
      await this.port.drain();
    }
  }

  /** The server's heat-ready: mask the lanes and reset, after the pause after the last heat. */
  prepareHeat(roundid: number, heat: number, lanemask: number): void {
    this.#roundid = roundid;
    this.#heat = heat;
    this.#lanemask = lanemask;
    const delay = this.flags.num('delay-reset-after-race');
    if (this.#lastFinishTime === 0 || delay === 0) this.events.send('PREPARE_HEAT_RECEIVED');
    else this.events.sendAfterMs(this.#lastFinishTime + delay * 1000 - Date.now(), 'PREPARE_HEAT_RECEIVED');
  }

  abortHeat(): void { this.events.send('ABORT_HEAT_RECEIVED'); }

  hasRemoteStart(): boolean {
    const rs = this.profile.remote_start;
    return !!rs && (!rs.has_remote_start || this.#condition(rs.has_remote_start));
  }

  async remoteStart(): Promise<void> {
    if (!this.hasRemoteStart()) return;
    await this.#exclusive(async () => {
      await this.port.write(this.profile.remote_start!.command);
      await this.port.drain();
    });
    if (this.flags.bool('remote-start-starts-heat')) this.events.send('RACE_STARTED');
  }

  #condition(name: string | undefined): boolean {
    switch (name) {
      case undefined:
        return true;
      case 'fasttrack_poll_mark':
        return !this.flags.bool('fasttrack-automatic-gate-release') && !this.flags.bool('no-gate-watcher')
          && !this.flags.bool('fasttrack-disable-laser-reset') && this.#fasttrackLaserReset;
      case 'fasttrack_has_automatic_gate_release':
        return this.flags.bool('fasttrack-automatic-gate-release');
      default:
        return false;
    }
  }

  /** One look at the timer (every quarter second or so): overdue heats, poll commands, the gate. */
  poll(): Promise<void> {
    return this.#exclusive(async () => {
      const deadline = Date.now() + POLL_RESPONSE_DEADLINE_MS;
      if (this.sm.state === 'RUNNING' && this.#overdueTime !== 0 && Date.now() >= this.#overdueTime) {
        // No gate polling while running, so no contact either: don't call that lost
        this.port.noticeContact();
        this.#overdueTime = 0;
        this.events.send('OVERDUE');
      }
      const poller = this.profile.poll?.[this.sm.state];
      if (poller && this.#condition(poller.condition)) await this.port.writeCommands(poller.commands);
      if (this.profile.gate_watcher && this.sm.gateStateIsKnowable && this.sm.state !== 'RUNNING') {
        this.port.checkConnection();
        for (const d of this.#gateWatchDetectors) d.activateFor(POLL_RESPONSE_DEADLINE_MS);
        await this.port.write(this.profile.gate_watcher.command);
      }
      while (await this.port.next(deadline) !== null) { /* detectors do the work */ }
      if (this.port.closed) throw new LostConnection('The port closed.');
    });
  }

  async #onEvent(event: TimerEventName, args: EventArgs): Promise<void> {
    // RACE_STARTED has to move the state machine to RUNNING (issue #200)
    this.sm.onEvent(event);
    const custom = this.profile.on?.[event];
    if (custom) {
      await this.#exclusive(async () => {
        // Pack936: an 'rg' too soon after the gate opens resends the last results
        await this.port.drain(50);
        await this.port.writeCommands(custom);
      });
    }
    switch (event) {
      case 'PREPARE_HEAT_RECEIVED':
        await this.#maskLanes(this.#lanemask);
        this.#overdueTime = 0;
        break;
      case 'ABORT_HEAT_RECEIVED':
        this.#lastFinishTime = 0;
        this.#roundid = this.#heat = 0;
        break;
      case 'RACE_STARTED': {
        const after = this.flags.num('reset-after-start');
        this.#overdueTime = after === 0 ? 0 : Date.now() + after * 1000;
        this.onRaceStarted();
        break;
      }
      case 'RACE_FINISHED':
        this.#lastFinishTime = Date.now();
        if (this.#result) this.onRaceFinished({ roundid: this.#roundid, heat: this.#heat, lanes: this.#result.lanes });
        this.#roundid = this.#heat = 0;
        this.#result = null;
        this.#overdueTime = 0;
        break;
      case 'LANE_RESULT': {
        // lane (a digit, or A for lane 1), time, optional place (! for first)
        const laneChar = (args[0] ?? '').charCodeAt(0);
        const lane = laneChar >= 48 && laneChar <= 57 ? laneChar - 49 + 1 : laneChar - 65 + 1;
        const time = scaledTime(zeroesToNines(args[1] ?? ''), this.profile.options.timer_scale_factor || 1);
        if (this.#result) {
          const wasFilled = this.#result.isFilled;
          const place = args[2] ? args[2].charCodeAt(0) - 33 + 1 : 0;
          this.#result.setLane(lane, time, place);
          // Just one RACE_FINISHED, even with extra results for masked lanes
          if (this.#result.isFilled && !wasFilled) this.events.send('RACE_FINISHED');
        }
        break;
      }
      case 'PARTIAL_LANE_RESULT_LANE_NUM':
        this.#partialLane = args[0];
        break;
      case 'PARTIAL_LANE_RESULT_TIME':
        await this.events.sendImmediately('LANE_RESULT', [this.#partialLane, args[0]]);
        this.#partialLane = undefined;
        break;
      case 'LANE_COUNT':
        this.detectedLaneCount = (args[0] ?? '').charCodeAt(0) - 49 + 1;
        break;
      case 'OVERDUE':
        this.#log('Race timed out');
        this.events.sendAfterMs(GIVE_UP_AFTER_OVERDUE_MS, 'GIVING_UP');
        break;
      case 'GATE_WATCHER_NOT_SUPPORTED':
        // Some FastTrack timers are set not to report the gate; stop asking
        this.sm.setGateStateNotKnowable();
        break;
      case 'FASTTRACK_NO_LASER_RESET':
        this.#fasttrackLaserReset = false;
        break;
      default:
        break;
    }
  }

  #maskLanes(lanemask: number): Promise<void> {
    return this.#exclusive(async () => {
      const prep = this.profile.heat_prep;
      if (prep) {
        if (prep.unmask !== undefined) {
          await this.port.drain();
          await this.port.write(prep.unmask);
          const nlanes = this.detectedLaneCount || this.profile.options.max_lanes || 0;
          for (let lane = 0; lane < nlanes; ++lane) {
            if ((lanemask & (1 << lane)) === 0) {
              await this.port.drain();
              await this.port.write(prep.mask! + String.fromCharCode(prep.lane!.charCodeAt(0) + lane));
            }
          }
        } else if (prep.embedded_mask_command) {
          const c = prep.embedded_mask_command;
          await this.port.drain();
          await this.port.write(embeddedFieldCommand(c.command, c.offset, c.nbytes, lanemask));
        }
        if (prep.reset !== undefined) {
          await this.port.drain();
          await this.port.write(prep.reset);
        }
        await this.port.drain();
      }
      this.#result = new HeatResult(lanemask);
    });
  }

  async close(): Promise<void> {
    this.events.stop();
    await this.port.close();
  }
}

/** The profile as the flags change it: FastTrack without its enhanced format. */
function adjustedProfile(profile: Profile, flags: TimerFlags): Profile {
  if (profile.key === 'FastTrack-K' && flags.bool('skip-enhanced-format') && profile.setup) {
    return { ...profile, setup: { commands: profile.setup.commands.filter((c) => c !== 'N2') } };
  }
  return profile;
}
