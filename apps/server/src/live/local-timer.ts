// The track timer plugged into this computer: when it's switched on in
// Settings, the server finds the timer on a serial port (trying each timer
// model's way of asking "who are you?"), and then plays the part DerbyNet's
// timer software did: it holds the timer conversation (timerConversation:
// HELLO, IDENTIFIED, HEARTBEAT, STARTED, FINISHED, MALFUNCTION, FLAGS) in
// this process, and does what the replies say (stage a heat, abort, start
// remotely, change a setting, port or model).
//
// While it's connected it counts as a real timer, so the simulated timer
// steps aside.

import { appendFileSync } from 'node:fs';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { setHasRemoteStart, setTimerLogFile, TIMER_NOT_CONNECTED, TimerState } from '../domain/timer.ts';
import { noteRealTimerContact, timerConversation } from '../routes/timer-message.ts';
import { TimerClient } from '../timer/client.ts';
import type { PortChoice } from '../timer/client.ts';
import { PROFILES } from '../timer/profiles.ts';
import { finishedMessage } from '../timer/protocol.ts';
import type { Fields, TimerReply } from '../timer/protocol.ts';
import { listSerialPorts, listWindowsPorts, openCommandPort, openSerialPort } from '../timer/serial.ts';

export const LOCAL_TIMER_AGENT = 'DerbyNext timer (this computer)';
const TIMER_MESSAGE_PERMISSION = 4096;
const TICK_MS = 250;

interface Race {
  db: TypedDb;
  settings: Settings;
  homedir: string | false | null;
}

export function localTimerEnabled(settings: Settings): boolean {
  return settings.boolean('local-timer');
}

/** What the Settings page shows about the timer on this computer. */
export interface LocalTimerStatus {
  enabled: boolean;
  /** off, searching, connected */
  state: 'off' | 'searching' | 'connected';
  port: string;
  model: string;
  identifier: string;
  /** Why it isn't connected, when there's a reason */
  problem: string;
  /** The ports it can see */
  ports: { path: string; label: string }[];
  /** The port and model chosen in Settings ('' for any) */
  chosenPort: string;
  chosenModel: string;
  models: { key: string; name: string }[];
}

/**
 * For testing: DERBYNEXT_TIMER_COMMAND runs a program as the "serial port"
 * (e.g. "node timer/testing/fake-fasttrack-q.ts --lanes 4"). Only from the
 * environment, never from the race's settings.
 */
function testCommand(): string[] | null {
  const cmd = process.env.DERBYNEXT_TIMER_COMMAND?.trim();
  return cmd ? cmd.split(/\s+/) : null;
}

let running: LocalTimer | null = null;

/** The Settings page's view of the timer on this computer (off when the server runs none, e.g. in tests). */
export function localTimerStatus(settings: Settings): LocalTimerStatus {
  if (running) return running.status(settings);
  return {
    enabled: localTimerEnabled(settings), state: 'off', port: '', model: '', identifier: '', problem: '',
    ports: [], chosenPort: settings.string('local-timer-port', ''), chosenModel: settings.string('local-timer-model', ''),
    models: PROFILES.map((p) => ({ key: p.key, name: p.name })),
  };
}

export class LocalTimer {
  #openRace: () => Promise<Race | null>;
  #publish: (action: string) => void;
  #log: (line: string) => void;
  #interval: NodeJS.Timeout | null = null;
  #busy = false;
  #race: Race | null = null;
  readonly #client: TimerClient;

  constructor(openRace: () => Promise<Race | null>, publish: (action: string) => void, { log = () => {} }: { log?: (line: string) => void } = {}) {
    this.#openRace = openRace;
    this.#publish = publish;
    this.#log = log;
    this.#client = new TimerClient({
      interfaceName: 'derbynext',
      send: (fields) => this.#send(fields),
      ports: () => this.#ports(),
      chosenModel: () => this.#race?.settings.string('local-timer-model', '') ?? '',
      chosenPort: () => (testCommand() ? '' : this.#race?.settings.string('local-timer-port', '') ?? ''),
      assignPort: async (port) => await this.#race?.settings.set('local-timer-port', port),
      assignModel: async (key) => await this.#race?.settings.set('local-timer-model', key),
      log: this.#log,
      io: async (dir, text, sendLogs) => { if (sendLogs && this.#race) await appendTimerLog(this.#race, dir, text); },
      disconnected: async () => await this.#notConnected(),
      changed: () => this.#publish('timer-message'),
    });
  }

  start(): void {
    running = this;
    this.#interval ??= setInterval(() => void this.tick(), TICK_MS);
    this.#interval.unref();
  }

  async stop(): Promise<void> {
    if (running === this) running = null;
    if (this.#interval) clearInterval(this.#interval);
    this.#interval = null;
    await this.#client.disconnect();
  }

  status(settings: Settings): LocalTimerStatus {
    const d = this.#client.device;
    const enabled = localTimerEnabled(settings);
    const command = testCommand();
    return {
      enabled,
      state: !enabled ? 'off' : d ? 'connected' : 'searching',
      port: d?.port.port.name ?? '',
      model: d?.profile.name ?? '',
      identifier: d?.identifier ?? '',
      problem: enabled && !d ? this.#client.problem : '',
      ports: command ? [{ path: 'test-command', label: command.join(' ') }] : listSerialPorts(),
      chosenPort: settings.string('local-timer-port', ''),
      chosenModel: settings.string('local-timer-model', ''),
      models: PROFILES.map((p) => ({ key: p.key, name: p.name })),
    };
  }

  /** One step: find the timer, poll it, keep in touch with the race. */
  async tick(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const race = await this.#openRace();
      if (race) this.#race = race;
      await this.#client.tick(!!race && localTimerEnabled(race.settings));
    } catch (err) {
      this.#log(`local timer: ${(err as Error).stack ?? err}`);
    } finally {
      this.#busy = false;
    }
  }

  async #ports(): Promise<PortChoice> {
    const command = testCommand();
    if (command) return { ports: ['test-command'], open: async () => openCommandPort(command[0]!, command.slice(1)) };
    const chosen = this.#race?.settings.string('local-timer-port', '') ?? '';
    const all = process.platform === 'win32' ? await listWindowsPorts() : listSerialPorts();
    return { ports: chosen ? [chosen] : all.map((p) => p.path), open: openSerialPort };
  }

  /** Switched off: the race has no timer now. */
  async #notConnected(): Promise<void> {
    const race = this.#race;
    if (!race) return;
    const state = await TimerState.load(race.db, race.settings);
    state.toState(TIMER_NOT_CONNECTED);
    await state.write(false);
    await setHasRemoteStart(race.db, false);
    await race.settings.set('timer_current', '');
  }

  async #send(fields: Fields): Promise<TimerReply> {
    const race = this.#race;
    if (!race) throw new Error('No race open');
    const post = new Map<string, string>([['action', 'timer-message'], ...fields]);
    noteRealTimerContact();
    const reply = await timerConversation(race.db, race.settings, post, {
      permissions: TIMER_MESSAGE_PERMISSION, homedir: race.homedir, userAgent: LOCAL_TIMER_AGENT, log: this.#log,
    });
    if (post.get('message') !== 'HEARTBEAT') this.#publish('timer-message');
    return reply;
  }
}

/** The serial conversation, in the race's timer log (when the race asks for it). */
async function appendTimerLog(race: Race, dir: string, text: string): Promise<void> {
  try {
    let file = race.settings.string('timer-log', '');
    if (file === '') file = await setTimerLogFile(race.settings);
    appendFileSync(file, `${new Date().toISOString()} ${dir} ${text}\n`);
  } catch {
    // no log, no matter
  }
}

export { finishedMessage };
