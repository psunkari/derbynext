// The timer's side of its conversation with the race: find the timer on a
// serial port, say HELLO and IDENTIFIED, report heats started and finished,
// keep in touch with HEARTBEATs, and do what the replies say (stage a heat,
// abort, start remotely, change a setting, the port or the model).
//
// The server uses it for a timer plugged into the server's own computer
// (live/local-timer.ts), and the /timer page uses it for a timer plugged
// into a laptop, over Web Serial, talking to a server that may be far away.
// The host carries the messages and opens the ports.
//
// Every message but a heartbeat waits in an outbox until the race has it, so
// a heat isn't lost when the connection to the server drops for a while.
// Polling the timer and talking to the race run separately: a slow reply
// never holds up the timer (which counts two seconds of quiet as unplugged).

import type { FinishedHeat, TimerDevice } from './engine.ts';
import { TimerFlags } from './flags.ts';
import { LostConnection } from './line-port.ts';
import type { RawPort } from './line-port.ts';
import { findTimer } from './prober.ts';
import { PROFILES } from './profiles.ts';
import type { Profile } from './profiles.ts';
import { finishedMessage } from './protocol.ts';
import type { Fields, TimerReply } from './protocol.ts';

const HEARTBEAT_MS = 1000;
/** How often to look again when no timer answered */
const SEARCH_AGAIN_MS = 3000;
/** How often to try the race again when it can't be reached */
const RETRY_MS = 2000;

export interface PortChoice {
  /** The ports to try, in order */
  ports: string[];
  open(port: string, params: Profile['params']): Promise<RawPort>;
}

export interface TimerHost {
  /** The HELLO message's interface, e.g. derbynext */
  interfaceName: string;
  /** Delivers one timer-message; null when it couldn't (no connection), to be tried again. */
  send(fields: Fields): Promise<TimerReply | null>;
  /** The ports to try (the chosen one, or all of them) and how to open one */
  ports(): Promise<PortChoice>;
  /** The model chosen ('' for any) */
  chosenModel(): string;
  /** The port the timer must be on ('' for any) */
  chosenPort(): string;
  /** The race chose the port or the model (from the Timer Test page) */
  assignPort?(port: string): void;
  assignModel?(key: string): void;
  log(line: string): void;
  /** The serial conversation, a line at a time; sendLogs says whether the race wants it */
  io?(direction: '<-' | '->' | '--', text: string, sendLogs: boolean): void;
  /** Extra IDENTIFIED fields for the port (e.g. its USB vendor and product) */
  identity?(port: string): Fields;
  /** Something the status shows changed */
  changed?(): void;
  /** The outbox changed (the /timer page keeps it, in case the page reloads) */
  saveOutbox?(outbox: Fields[]): void;
  /** The timer was switched off */
  disconnected?(): void;
}

/** A heat's results (FINISHED), which matter even after the timer's gone. */
export function isResult(fields: Fields): boolean {
  return fields.some(([k, v]) => k === 'message' && v === 'FINISHED');
}

export type HeatReady = NonNullable<TimerReply['heat-ready']>;

export class TimerClient {
  readonly flags = new TimerFlags();
  device: TimerDevice | null = null;
  /** Why there's no timer, when there's a reason */
  problem = '';
  /** Whether the race got the last message */
  online = true;
  /** Why the race refused the last message it refused ('' once one is accepted) */
  refusal = '';
  /** Another timer talking to the race (its user agent), from the last reply */
  competing = '';
  /** The heat the race staged last */
  staged: HeatReady | null = null;
  /** The heat finished last */
  lastFinished: FinishedHeat | null = null;
  /** Whether the race wants the serial conversation logged */
  sendLogs = false;
  readonly #host: TimerHost;
  #outbox: Fields[];
  #enabled = false;
  #searching = false;
  #lastSearch = 0;
  #lastMessage = 0;
  #lastAttempt = 0;
  #polling = false;
  #sending = false;

  constructor(host: TimerHost, outbox: Fields[] = []) {
    this.#host = host;
    this.#outbox = [...outbox];
  }

  get searching(): boolean { return this.#searching; }
  /** Messages waiting for the race */
  get waiting(): number { return this.#outbox.length; }

  /** One step (every quarter second or so): find or poll the timer, and keep in touch with the race. */
  async tick(enabled: boolean): Promise<void> {
    this.#enabled = enabled;
    if (!enabled) {
      await this.disconnect();
      void this.#talk();  // results from before still go
      return;
    }
    void this.#talk();
    if (this.#polling) return;
    this.#polling = true;
    try {
      const device = this.device;
      if (!device) {
        if (!this.#searching && Date.now() - this.#lastSearch >= SEARCH_AGAIN_MS) void this.#search();
        return;
      }
      const port = this.#host.chosenPort();
      const model = this.#host.chosenModel();
      if ((port && port !== device.port.port.name) || (model && model !== device.profile.key)) {
        // A different port or model chosen: start over with it
        await this.#close();
        this.#lastSearch = 0;
        return;
      }
      try {
        await device.poll();
      } catch (err) {
        await this.#lost(device, err instanceof LostConnection ? err.message : `Timer trouble: ${(err as Error).message}`);
      }
    } catch (err) {
      this.#host.log(`timer: ${(err as Error).stack ?? err}`);
    } finally {
      this.#polling = false;
    }
  }

  /** Look for the timer now (instead of waiting to look again). */
  searchNow(): void { this.#lastSearch = 0; }

  /** Switched off: close the port. Of what was waiting, only results still go. */
  async disconnect(): Promise<void> {
    this.#enabled = false;
    const results = this.#outbox.filter(isResult);
    if (results.length !== this.#outbox.length) {
      this.#outbox = results;
      this.#host.saveOutbox?.(this.#outbox);
    }
    if (!this.device) return;
    await this.#close();
    this.problem = '';
    this.staged = null;
    this.#host.disconnected?.();
    this.#host.changed?.();
  }

  async #close(): Promise<void> {
    const device = this.device;
    this.device = null;
    await device?.close().catch(() => {});
  }

  #queue(fields: Fields): void {
    this.#outbox.push(fields);
    this.#host.saveOutbox?.(this.#outbox);
    void this.#talk();
  }

  /** Sends what's waiting, then a heartbeat when it's time. */
  async #talk(): Promise<void> {
    if (this.#sending) return;
    this.#sending = true;
    try {
      while (this.#outbox.length > 0) {
        const reply = await this.#deliver(this.#outbox[0]!);
        if (!reply) return;
        this.#outbox.shift();
        this.#host.saveOutbox?.(this.#outbox);
        await this.#react(reply);
      }
      if (this.device && Date.now() - this.#lastMessage >= HEARTBEAT_MS) {
        const reply = await this.#deliver([['message', 'HEARTBEAT'], ['confirmed', '1']]);
        if (reply) await this.#react(reply);
      }
    } catch (err) {
      this.#host.log(`timer: ${(err as Error).stack ?? err}`);
    } finally {
      this.#sending = false;
    }
  }

  async #deliver(fields: Fields): Promise<TimerReply | null> {
    if (!this.online && Date.now() - this.#lastAttempt < RETRY_MS) return null;
    this.#lastAttempt = this.#lastMessage = Date.now();
    let reply: TimerReply | null;
    try {
      reply = await this.#host.send([...fields, ['remote-start', this.device?.hasRemoteStart() ? 'YES' : 'NO']]);
    } catch (err) {
      this.#host.log(`timer: can't reach the race: ${(err as Error).message}`);
      reply = null;
    }
    if (this.online !== (reply !== null)) {
      this.online = reply !== null;
      this.#host.changed?.();
    }
    return reply;
  }

  async #react(reply: TimerReply): Promise<void> {
    const before = `${this.refusal}|${this.competing}|${this.staged?.roundid}#${this.staged?.heat}`;
    this.sendLogs = reply['remote-log'];
    this.refusal = reply.ok ? '' : (reply.message ?? reply.code ?? 'Refused');
    this.competing = reply.competing ?? '';
    const device = this.device;
    if (reply.abort) {
      device?.abortHeat();
      this.staged = null;
    }
    const ready = reply['heat-ready'];
    if (ready) {
      this.staged = ready;
      device?.prepareHeat(ready.roundid, ready.heat, ready['lane-mask']);
    }
    if (reply['remote-start']) await device?.remoteStart();
    for (const { flag, value } of reply['assign-flags'] ?? []) this.flags.assign(flag, value);
    let reconnect = false;
    if (reply['assign-port'] !== undefined && this.#host.assignPort) {
      this.#host.assignPort(reply['assign-port']);
      reconnect = true;
    }
    if (reply['assign-device'] !== undefined && this.#host.assignModel) {
      this.#host.assignModel(reply['assign-device']);
      reconnect = true;
    }
    if (reconnect && device) {
      await this.#close();
      this.#lastSearch = 0;
    }
    if (reply.query) {
      const { ports } = await this.#host.ports();
      this.#queue([
        ['message', 'FLAGS'], ...this.flags.messageFields(), ['ports', ports.join(',')],
        ...PROFILES.map((p) => [`device-${p.key}`, p.name] as [string, string]),
      ]);
    }
    if (before !== `${this.refusal}|${this.competing}|${this.staged?.roundid}#${this.staged?.heat}`) this.#host.changed?.();
  }

  async #search(): Promise<void> {
    this.#searching = true;
    this.#host.changed?.();
    try {
      const { ports, open } = await this.#host.ports();
      if (ports.length === 0) {
        this.problem = 'No serial ports found. Is the timer plugged in?';
        return;
      }
      const model = this.#host.chosenModel();
      const device = await findTimer({
        ports,
        profileKey: model || undefined,
        open,
        flags: this.flags,
        log: (line) => this.#host.log(line),
        io: (dir, text) => this.#io(dir, text),
        cancelled: () => !this.#enabled,
      });
      if (!device) {
        this.problem = `No timer answered on ${ports.join(', ')}.`;
        return;
      }
      if (!this.#enabled) {
        await device.close();
        return;
      }
      device.onRaceStarted = () => { this.#queue([['message', 'STARTED']]); };
      device.onRaceFinished = (heat) => {
        this.lastFinished = heat;
        this.#queue(finishedMessage(heat, this.flags));
        this.#host.changed?.();
      };
      this.device = device;
      this.problem = '';
      this.#queue([['message', 'HELLO'], ['interface', this.#host.interfaceName]]);
      this.#queue([
        ['message', 'IDENTIFIED'], ['timer', device.profile.key], ['human', device.profile.name],
        ['ident', device.identifier], ['confirmed', device.profile.prober ? '1' : '0'],
        ...(device.detectedLaneCount ? [['lane_count', String(device.detectedLaneCount)] as [string, string]] : []),
        ...(this.#host.identity?.(device.port.port.name) ?? []),
      ]);
    } catch (err) {
      this.problem = (err as Error).message;
      this.#host.log(`timer: ${(err as Error).stack ?? err}`);
    } finally {
      this.#lastSearch = Date.now();
      this.#searching = false;
      this.#host.changed?.();
    }
  }

  /** The timer stopped answering (unplugged?): tell the race, and look for it again. */
  async #lost(device: TimerDevice, why: string): Promise<void> {
    if (this.device !== device) return;
    this.#host.log(`timer: lost the timer: ${why}`);
    this.device = null;
    this.problem = why;
    this.#queue([['message', 'MALFUNCTION'], ['detectable', '1'], ['error', why]]);
    await device.close().catch(() => {});
    this.#lastSearch = Date.now();
    this.#host.changed?.();
  }

  #io(dir: '<-' | '->' | '--', text: string): void {
    if (this.flags.bool('debug-io')) this.#host.log(`timer ${dir} ${text}`);
    this.#host.io?.(dir, text, this.sendLogs);
  }
}
