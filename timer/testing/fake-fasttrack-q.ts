#!/usr/bin/env node
// A pretend Micro Wizard FastTrack Q-series timer, for testing DerbyNext
// without a track. It speaks the serial protocol the FastTrack profile
// (FastTrack-K in apps/server/src/timer/profiles.ts) expects, on stdin and
// stdout, so DerbyNext can run it in place of a serial port:
//
//   DERBYNEXT_TIMER_COMMAND="node timer/testing/fake-fasttrack-q.ts --lanes 4" npm start
//   (or: npm run fake-timer -- --lanes 4)
//
// What it does, like the real timer (commands end in CR LF; it echoes each):
//   RV              copyright and model lines (how the driver recognizes it)
//   RF              feature bits (laser reset supported)
//   RE, N0..N3      reset eliminator mode, result format: acknowledged
//   MG, MA..MF      unmask all lanes, mask one lane (lanes left out of a heat)
//   RG              start gate: RG1 closed, RG0 open
//   LR              laser reset (with an automatic gate, also releases it)
//   LG, LN, LO      automatic gate release controls
//   RA              force the race to end and report now
// When the gate opens the race runs in real time, then it reports one line:
//   A=3.012! B=3.105" C=0.000  D=3.311#
// (place marks ! " # $ % & for 1st..6th; 0.000 is a lane that didn't finish
// or was masked).
//
// Unless told otherwise (--start), it drops the gate itself a few seconds
// after each heat is staged, and closes it again after the heat, so a whole
// race day runs unattended. Everything it does is logged to --log, never to
// stdout or stderr: stdout is the timer talking.
//
// Control it while it runs with --control-port (see `--help`).

import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const HELP = `fake-fasttrack-q: a pretend FastTrack Q-series timer on stdin/stdout

Options:
  --lanes N            lanes on the track, 1-6 (default 4)
  --start MODE         auto: drop the gate --start-delay after a heat is staged (default)
                       remote: only when the driver asks (LG; LR with --auto-gate)
                       manual: only through the control port
  --start-delay SEC    seconds from the driver seeing the gate closed for a staged
                       heat to the gate dropping (default 5)
  --reset-delay SEC    seconds from results to the gate closing again (default 4)
  --auto-gate          an automatic gate release is installed (LR/LG release it)
  --min-time SEC       fastest car (default 2.9)
  --max-time SEC       slowest car (default 3.6)
  --race-timeout SEC   report after this long even if lanes haven't finished (default 8)
  --dnf-rate P         chance a car doesn't finish, 0-1 (default 0)
  --tie-rate P         chance a heat has a tie for first, 0-1 (default 0)
  --unplug-after N     stop answering after N heats, as if unplugged (default never)
  --speed X            run races X times faster than real time (default 1)
  --seed N             random seed, for repeatable races
  --model TEXT         model line reported by RV (default "Model: Q1 ...")
  --control-port PORT  HTTP control on 127.0.0.1:PORT:
                         GET  /                 state
                         POST /start            drop the gate now
                         POST /gate/open|close  move the gate
                         POST /next?A=3.1&C=dnf set the next heat's results
                         POST /unplug, /plug    stop or resume answering
  --log FILE           log commands and results here
`;

const { values: opt } = parseArgs({
  options: {
    lanes: { type: 'string', default: '4' },
    start: { type: 'string', default: 'auto' },
    'start-delay': { type: 'string', default: '5' },
    'reset-delay': { type: 'string', default: '4' },
    'auto-gate': { type: 'boolean', default: false },
    'min-time': { type: 'string', default: '2.9' },
    'max-time': { type: 'string', default: '3.6' },
    'race-timeout': { type: 'string', default: '8' },
    'dnf-rate': { type: 'string', default: '0' },
    'tie-rate': { type: 'string', default: '0' },
    'unplug-after': { type: 'string' },
    speed: { type: 'string', default: '1' },
    seed: { type: 'string' },
    model: { type: 'string', default: 'Model: Q1  Version 2.01  Serial Number 20480' },
    'control-port': { type: 'string' },
    log: { type: 'string' },
    help: { type: 'boolean', default: false },
  },
});

if (opt.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const num = (name: keyof typeof opt, lo: number, hi: number): number => {
  const v = Number(opt[name]);
  if (!Number.isFinite(v) || v < lo || v > hi) {
    process.stdout.write(`fake-fasttrack-q: --${name} must be from ${lo} to ${hi}\n`);
    process.exit(2);
  }
  return v;
};

const LANES = num('lanes', 1, 6);
const START = opt.start as 'auto' | 'remote' | 'manual';
if (!['auto', 'remote', 'manual'].includes(START)) {
  process.stdout.write('fake-fasttrack-q: --start must be auto, remote or manual\n');
  process.exit(2);
}
const SPEED = num('speed', 0.01, 100);
const START_DELAY_MS = num('start-delay', 0, 3600) * 1000;
const RESET_DELAY_MS = num('reset-delay', 0, 3600) * 1000;
const MIN_TIME = num('min-time', 0.5, 9);
const MAX_TIME = num('max-time', MIN_TIME, 9.9);
const RACE_TIMEOUT = num('race-timeout', MAX_TIME, 99);
const DNF_RATE = num('dnf-rate', 0, 1);
const TIE_RATE = num('tie-rate', 0, 1);
const UNPLUG_AFTER = opt['unplug-after'] === undefined ? Infinity : num('unplug-after', 0, 1e6);
const PLACE_MARKS = '!"#$%&';

// mulberry32: small, seedable, good enough for lap times
let seed = opt.seed === undefined ? (Date.now() ^ 0x9e3779b9) >>> 0 : Number(opt.seed) >>> 0;
function random(): number {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function log(msg: string): void {
  if (opt.log) appendFileSync(opt.log, `${new Date().toISOString()} ${msg}\n`);
}

/** A lane's result: seconds, or null for didn't finish. */
type LaneTime = number | null;

/** The line the timer reports: every lane, masked and unfinished ones as 0.000. */
export function resultLine(times: LaneTime[], masked: ReadonlySet<number>): string {
  const finished = times
    .map((t, i) => ({ lane: i, t }))
    .filter((x): x is { lane: number; t: number } => x.t !== null && !masked.has(x.lane));
  const placeOf = (t: number): number => 1 + finished.filter((x) => x.t < t).length;
  return times.map((t, i) => {
    const letter = String.fromCharCode(65 + i);
    if (t === null || masked.has(i)) return `${letter}=0.000 `;
    return `${letter}=${t.toFixed(3)}${PLACE_MARKS[placeOf(t) - 1] ?? ' '}`;
  }).join(' ');
}

class FakeQTimer {
  gateClosed = true;
  masked = new Set<number>();
  staged = false;
  racing = false;
  plugged = true;
  heatsRun = 0;
  /** Results for the next heat, if set through the control port */
  nextTimes: (LaneTime | undefined)[] | null = null;
  #raceTimes: LaneTime[] = [];
  #awaitingSet = false;
  #timers: NodeJS.Timeout[] = [];

  readonly write: (line: string) => void;

  constructor(write: (line: string) => void) {
    this.write = write;
  }

  #after(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.#timers = this.#timers.filter((x) => x !== t);
      fn();
    }, ms / SPEED);
    this.#timers.push(t);
  }

  #cancelPending(): void {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
  }

  #send(line: string): void {
    if (!this.plugged) return;
    log(`> ${line}`);
    this.write(`${line}\r\n`);
  }

  handle(raw: string): void {
    const cmd = raw.trim().toUpperCase();
    if (!this.plugged || cmd === '') return;
    log(`< ${cmd}`);
    if (cmd === 'RG') {
      // Echo and state on one line, as the real timer does
      this.#send(`RG${this.gateClosed ? 1 : 0}`);
      if (this.gateClosed && this.#awaitingSet) {
        // The driver has seen the gate closed for the staged heat: it's ready
        this.#awaitingSet = false;
        this.#after(START_DELAY_MS, () => this.openGate('auto start'));
      }
      return;
    }
    this.#send(cmd);
    if (cmd === 'RV') {
      this.#send('Copyright (c) Micro Wizard 2004-2021');
      this.#send(opt.model);
    } else if (cmd === 'RF') {
      // Sequence of finish, countdown, laser reset, force end, eliminator,
      // reverse lanes, mask lanes, serial data: all supported
      this.#send('1111 1111');
    } else if (cmd === 'MG') {
      this.masked.clear();
      this.#stage();
    } else if (/^M[A-F]$/.test(cmd)) {
      this.masked.add(cmd.charCodeAt(1) - 65);
      this.#send('*');
    } else if (cmd === 'LR') {
      this.#send('*');
      // Re-arms a laser start sensor; with an automatic gate, releases it
      if (opt['auto-gate'] && START !== 'manual') this.release('LR');
    } else if (cmd === 'LG' || cmd === 'LN') {
      this.#send('*');
      if (opt['auto-gate'] || START === 'remote') this.release(cmd);
    } else if (cmd === 'LO') {
      this.#send('*');
    } else if (cmd === 'RA') {
      this.#send('*');
      if (this.racing) this.#finish();
    } else if (/^(RE|N[0-3])$/.test(cmd)) {
      this.#send('*');
    } else {
      this.#send('?');
    }
  }

  /** A heat was staged (lanes unmasked, then the empty ones masked). */
  #stage(): void {
    this.staged = true;
    if (this.racing) this.#abort('restaged');
    if (START !== 'auto') return;
    this.#cancelPending();
    // The crew closes the gate for the staged heat; it drops --start-delay
    // after the driver has seen it closed (see RG)
    this.closeGate('staged');
    this.#awaitingSet = true;
    // A driver that doesn't watch the gate (-no-gate-watcher) never asks
    this.#after(3000 + START_DELAY_MS, () => {
      if (!this.#awaitingSet) return;
      this.#awaitingSet = false;
      this.openGate('auto start, gate not watched');
    });
  }

  /** The automatic gate release: a second of lights, then the gate drops. */
  release(why: string): void {
    if (this.racing || !this.gateClosed) return;
    log(`release requested (${why})`);
    this.#after(1000, () => this.openGate(why));
  }

  openGate(why: string): void {
    if (!this.gateClosed) return;
    this.gateClosed = false;
    log(`gate open (${why})`);
    this.#startRace();
  }

  closeGate(why: string): void {
    if (this.gateClosed) return;
    this.gateClosed = true;
    log(`gate closed (${why})`);
  }

  #startRace(): void {
    if (this.racing) return;
    this.racing = true;
    const inHeat = Array.from({ length: LANES }, (_, i) => i).filter((i) => !this.masked.has(i));
    const fixed = this.nextTimes;
    this.nextTimes = null;
    this.#raceTimes = Array.from({ length: LANES }, (_, i): LaneTime => {
      if (this.masked.has(i)) return null;
      if (fixed && fixed[i] !== undefined) return fixed[i] ?? null;
      if (random() < DNF_RATE) return null;
      return Math.round((MIN_TIME + random() * (MAX_TIME - MIN_TIME)) * 1000) / 1000;
    });
    if (!fixed && inHeat.length > 1 && random() < TIE_RATE) {
      const done = inHeat.filter((i) => this.#raceTimes[i] !== null)
        .sort((a, b) => (this.#raceTimes[a] as number) - (this.#raceTimes[b] as number));
      if (done.length > 1) this.#raceTimes[done[1]!] = this.#raceTimes[done[0]!]!;
    }
    const finished = this.#raceTimes.filter((t): t is number => t !== null);
    const allFinish = inHeat.every((i) => this.#raceTimes[i] !== null);
    // Report when the last car crosses, or at the timeout if one never does
    const reportAfter = allFinish && finished.length > 0 ? Math.max(...finished) : RACE_TIMEOUT;
    log(`race started: ${resultLine(this.#raceTimes, this.masked)}`);
    this.#after(reportAfter * 1000, () => this.#finish());
  }

  #finish(): void {
    if (!this.racing) return;
    this.#cancelPending();
    this.racing = false;
    this.staged = false;
    this.#send(resultLine(this.#raceTimes, this.masked));
    this.heatsRun += 1;
    if (this.heatsRun >= UNPLUG_AFTER) {
      log(`unplugged after ${this.heatsRun} heats`);
      this.plugged = false;
    }
    // The crew sets the gate back up
    if (START !== 'manual') this.#after(RESET_DELAY_MS, () => this.closeGate('reset after heat'));
  }

  #abort(why: string): void {
    log(`race abandoned (${why})`);
    this.#cancelPending();
    this.racing = false;
    this.#awaitingSet = false;
  }

  state(): Record<string, unknown> {
    return {
      lanes: LANES, start: START, gate: this.gateClosed ? 'closed' : 'open', staged: this.staged,
      racing: this.racing, masked: [...this.masked].map((i) => String.fromCharCode(65 + i)),
      plugged: this.plugged, heatsRun: this.heatsRun,
    };
  }
}

const timer = new FakeQTimer((s) => process.stdout.write(s));
log(`started: ${LANES} lanes, start=${START}, seed=${seed}`);

// The driver sends commands ending in CR LF
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => timer.handle(line));
input.on('close', () => {
  log('driver went away');
  process.exit(0);
});

if (opt['control-port']) {
  const port = num('control-port', 1, 65535);
  createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(`${JSON.stringify(body)}\n`);
    };
    if (req.method === 'GET' && url.pathname === '/') return reply(200, timer.state());
    if (req.method !== 'POST') return reply(405, { error: 'use POST' });
    switch (url.pathname) {
      case '/start':
        if (!timer.gateClosed) timer.closeGate('control: start');
        timer.openGate('control');
        break;
      case '/gate/open':
        timer.openGate('control');
        break;
      case '/gate/close':
        timer.closeGate('control');
        break;
      case '/unplug':
        timer.plugged = false;
        log('unplugged (control)');
        break;
      case '/plug':
        timer.plugged = true;
        log('plugged in (control)');
        break;
      case '/next': {
        const times: (LaneTime | undefined)[] = Array.from({ length: LANES }, () => undefined);
        for (const [k, v] of url.searchParams) {
          const lane = k.toUpperCase().charCodeAt(0) - 65;
          if (k.length !== 1 || lane < 0 || lane >= LANES) return reply(400, { error: `no lane ${k}` });
          const t = Number(v);
          times[lane] = v.toLowerCase() === 'dnf' ? null : Number.isFinite(t) && t > 0 ? t : undefined;
        }
        timer.nextTimes = times;
        break;
      }
      default:
        return reply(404, { error: 'unknown' });
    }
    reply(200, timer.state());
  }).listen(port, '127.0.0.1', () => log(`control on http://127.0.0.1:${port}/`));
}
