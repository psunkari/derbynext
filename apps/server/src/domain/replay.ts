// Instant-replay kiosk commands and status reporting.
//
// Deliberate difference from DerbyNet: if the websocket trigger socket fails, DerbyNet
// raises a fatal error and the request dies; here the failure is logged and
// the request carries on, since a replay hiccup shouldn't stop a race.

import { currentRace } from '../http/race-context.ts';
import { accessSync, appendFileSync, constants, readFileSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import type { RunningRound } from '../db/types.ts';
import { jsonEncode } from '../http/wire-json.ts';

const REPLAY_NOT_CONNECTED = 1;
export const REPLAY_CONNECTED = 2;
const REPLAY_TIMEOUT_LIMIT = 10;

const REPLAY_STATUS: Record<string, string> = {
  '0': 'Ready',
  '1': 'Recording',
  '2': 'Playing',
  '-1': 'Connecting...',
  '-2': 'No video source chosen',
  '-3': 'No audio source chosen',
  '-4': 'Recording error',
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

export class Replay {
  readonly #db: TypedDb;
  readonly #settings: Settings;
  readonly #homedir: string | false | null;
  readonly #log: (line: string) => void;

  private constructor(db: TypedDb, settings: Settings, homedir: string | false | null, log: (line: string) => void) {
    this.#db = db;
    this.#settings = settings;
    this.#homedir = homedir;
    this.#log = log;
  }

  /** Instant Replay as the race's settings have it now. */
  static async load(db: TypedDb, homedir: string | false | null, log: (line: string) => void = () => {}): Promise<Replay> {
    return new Replay(db, await Settings.load(db), homedir, log);
  }

  state(): number {
    return this.#state();
  }

  async drainQueue(): Promise<Map<number, string>> {
    let queue = '';
    const home = this.#homedirWritable();
    if (home) {
      const file = join(home, 'replay_queue');
      try {
        queue = readFileSync(file, 'utf8');
        writeFileSync(file, '');
      } catch {
        writeFileSync(file, '', { flag: 'a' });
      }
    } else {
      queue = await this.#db.transaction(async () => {
        const current = this.#settings.get('replay_queue') ?? '';
        await this.#settings.set('replay_queue', '');
        return current;
      });
    }
    const out = new Map<number, string>();
    queue.split('\n').forEach((cmd, i) => {
      if (cmd !== '') out.set(i, cmd);
    });
    return out;
  }

  test(): Promise<boolean> {
    return this.send(`TEST ${this.#timing()}`);
  }

  #state(): number {
    let state = this.#settings.integer('replay_state', REPLAY_NOT_CONNECTED);
    const lastContact = this.#settings.integer('replay_last_contact', 0);
    if (lastContact + REPLAY_TIMEOUT_LIMIT < nowSeconds()) state = REPLAY_NOT_CONNECTED;
    return state;
  }

  /** Where the replay queue file goes; null keeps it in the race's settings (always when hosted: servers share the race, not a disk). */
  #homedirWritable(): string | null {
    if (currentRace()) return null;
    if (!this.#homedir || typeof this.#homedir !== 'string') return null;
    try {
      if (!statSync(this.#homedir).isDirectory()) return null;
      accessSync(this.#homedir, constants.W_OK);
      return this.#homedir;
    } catch {
      return null;
    }
  }

  async #sendWsTrigger(msg: Record<string, unknown>): Promise<boolean> {
    if (currentRace()) return false;
    const portSetting = this.#settings.get('_ws_trigger_port');
    if (!portSetting || portSetting === '0') return false;
    const [port, host] = portSetting.split(/:(.*)/s);
    const json = jsonEncode(msg);
    const payload = `@${Buffer.byteLength(json)}\n${json}`;
    await new Promise<void>((resolve) => {
      const socket = net.connect({ host, port: Number(port) }, () => socket.end(payload));
      socket.on('close', () => resolve());
      socket.on('error', (err) => {
        this.#log(`replay websocket trigger failed: ${err.message}`);
        resolve();
      });
    });
    return true;
  }

  async send(cmd: string): Promise<boolean> {
    if (this.#state() !== REPLAY_CONNECTED) return false;
    const sent = await this.#sendWsTrigger({
      url: this.#settings.get('_websocket_url') ?? '',
      topic: 'replay-commands',
      type: 'replay-cmd',
      cmd,
    });
    if (sent) return true;

    const home = this.#homedirWritable();
    if (home) {
      appendFileSync(join(home, 'replay_queue'), cmd + '\n');
    } else {
      try {
        await this.#db.transaction(async () => {
          const prev = this.#settings.string('replay_queue', '');
          await this.#settings.set('replay_queue', prev + cmd + '\n');
        });
      } catch (err) {
        this.#log(`send_replay_message: transaction rolled back: ${(err as Error).message}`);
      }
    }
    return true;
  }

  #timing(): string {
    return `${this.#settings.string('replay-skipback', '4000')} ${this.#settings.string('replay-num-showings', '2')} ${this.#settings.string('replay-rate', '50')}`;
  }

  start(current: RunningRound): Promise<boolean> {
    const heat = String(current.heat ?? '').padStart(2, '0');
    return this.send(`START ${current.class}_Round${current.round ?? ''}_Heat${heat}`);
  }

  replay(): Promise<boolean> { return this.send(`REPLAY ${this.#timing()}`); }
  cancel(): Promise<boolean> { return this.send('CANCEL'); }
  raceStarts(): Promise<boolean> { return this.send(`RACE_STARTS ${this.#timing()}`); }
}

export interface JsonReplayStatus {
  last_contact: number;
  state: number;
  icon: string;
  connected: boolean;
  message: string;
}

export async function jsonReplay(db: TypedDb): Promise<JsonReplayStatus> {
  const settings = await Settings.load(db);
  let state = settings.integer('replay_state', 1);
  const reported = settings.get('replay_reported') || '0';
  const lastContact = settings.integer('replay_last_contact', 0);
  const now = nowSeconds();
  if (lastContact + 10 < now) state = 1;
  const trouble = settings.string('replay_trouble', '');
  let msg: string;
  let icon: string;
  if (state === 1) {
    msg = 'NOT CONNECTED';
    icon = 'img/status/not_connected.png';
  } else if (state === 2) {
    msg = `${REPLAY_STATUS[reported] ?? ''} (${now - lastContact} sec.)`;
    icon = 'img/status/ok.png';
  } else {
    msg = `TROUBLE: ${trouble}`;
    icon = 'img/status/trouble.png';
  }
  return { last_contact: lastContact, state, icon, connected: state !== 1, message: msg };
}
