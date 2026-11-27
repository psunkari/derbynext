// What the timer says, a line at a time: a LinePort reads from the serial
// port, splits it into lines (at a newline, or after a pause for timers that
// don't end their lines), and runs each line past the detectors, which turn
// matches into events. Writes add the timer's end-of-line.

import type { Detector } from './engine.ts';
import { sleep } from './clock.ts';
import type { TimerFlags } from './flags.ts';

/** A connection to the timer: a serial port, or a program for testing. */
export interface RawPort {
  /** e.g. /dev/ttyUSB0 */
  readonly name: string;
  write(data: string): Promise<void>;
  /** Called with whatever arrives; and once with an Error (or null) when the port closes. */
  onData(listener: (chunk: string) => void): void;
  onClose(listener: (err: Error | null) => void): void;
  close(): Promise<void>;
}

/** How long to let a command's reply arrive before moving on. */
export const COMMAND_DRAIN_MS = 100;
/** No word from the timer for this long, while we're asking it things, means it's gone. */
const LOST_CONTACT_MS = 2000;

/** Control characters made visible, for logs. */
export function describe(s: string): string {
  let out = '';
  for (const c of s) {
    const code = c.charCodeAt(0);
    if (code >= 32 && code !== 127) out += c;
    else out += c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : `\\{${code}}`;
  }
  return out;
}

export interface TimerIoLog {
  (direction: '<-' | '->' | '--', text: string): void;
}

export class LinePort {
  readonly port: RawPort;
  eol = '';
  detectors: Detector[] = [];
  #leftover = '';
  #lines: string[] = [];
  #lastReceived = Date.now();
  #closed: Error | null | undefined = undefined;
  readonly #flags: TimerFlags;
  readonly #log: TimerIoLog;

  constructor(port: RawPort, flags: TimerFlags, log: TimerIoLog) {
    this.port = port;
    this.#flags = flags;
    this.#log = log;
    port.onData((chunk) => {
      this.#lastReceived = Date.now();
      if (this.#flags.bool('debug-io')) this.#log('--', `read(${describe(chunk)})`);
      this.#leftover += chunk;
      let nl: number;
      while ((nl = this.#leftover.indexOf('\n')) >= 0) {
        this.#enqueue(this.#leftover.slice(0, nl));
        this.#leftover = this.#leftover.slice(nl + 1);
      }
    });
    port.onClose((err) => { this.#closed = err; });
  }

  get closed(): boolean { return this.#closed !== undefined; }

  noticeContact(): void { this.#lastReceived = Date.now(); }

  /** Throws when the timer has gone quiet (or the port closed). */
  checkConnection(): void {
    if (this.#closed !== undefined) throw new LostConnection(`The port closed${this.#closed ? `: ${this.#closed.message.replace(/\.$/, '')}` : ''}.`);
    const age = Date.now() - this.#lastReceived;
    if (age > LOST_CONTACT_MS) throw new LostConnection(`No response from timer in ${age}ms.`);
  }

  #enqueue(raw: string): void {
    const line = raw.trim();
    if (line.length > 0) this.#log('<-', line);
    const rest = this.applyDetectors(line);
    if (rest.length > 0) this.#lines.push(rest);
  }

  /** Runs the detectors over a line until none matches; returns what's left. */
  applyDetectors(text: string): string {
    let line = text.trim();
    let more = line.length > 0;
    while (more) {
      more = false;
      for (const d of this.detectors) {
        const rest = d.apply(line);
        if (rest !== line) {
          line = rest;
          more = line.length > 0;
          break;
        }
      }
    }
    return line;
  }

  async write(msg: string): Promise<void> {
    this.#log('->', msg);
    if (this.#closed !== undefined) throw new LostConnection('The port is closed.');
    await this.port.write(msg + this.eol);
  }

  /** The next line not taken by a detector, or null. */
  nextNoWait(): string | null {
    if (this.#lines.length > 0) return this.#lines.shift()!.trim();
    const wait = this.#flags.num('newline-expected-ms');
    if (this.#leftover.length > 0 && wait > 0 && Date.now() - this.#lastReceived > wait) {
      // A line with no newline: complete after a pause
      this.#log('<-', `${this.#leftover.trim()} (inferred end of line)`);
      const rest = this.applyDetectors(this.#leftover);
      this.#leftover = '';
      if (rest.length > 0) return rest;
    }
    return null;
  }

  async next(deadline: number): Promise<string | null> {
    do {
      const s = this.nextNoWait();
      if (s !== null) return s;
      if (this.#closed !== undefined) return null;
      await sleep(20);
    } while (Date.now() < deadline);
    return null;
  }

  /** Lets replies arrive (and detectors run) for a while, discarding other lines. */
  async drain(ms = COMMAND_DRAIN_MS): Promise<void> {
    const deadline = Date.now() + ms;
    while (await this.next(deadline) !== null) { /* discard */ }
  }

  async writeCommands(seq: { commands: string[] } | undefined): Promise<void> {
    for (const cmd of seq?.commands ?? []) {
      await this.write(cmd);
      await this.drain();
    }
  }

  async close(): Promise<void> {
    if (this.#closed === undefined) this.#closed = null;
    await this.port.close();
  }
}

export class LostConnection extends Error {}
