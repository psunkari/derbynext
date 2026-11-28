// Live updates: browsers keep a Server-Sent Events stream open on
// /_derbynext/changes. Legacy pages listen for `change` events (action names);
// modern pages listen for `state` events carrying the current typed race state.
// Hosted, each race's browsers hear only their race's changes (and get its
// state): a browser belongs to the race whose address it subscribed at, and a
// change to the race of the request that made it.

import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { hosted, postgresUrl, serverPool } from '../db/race-db.ts';
import { currentRace, type RaceContext, withRace } from '../http/race-context.ts';
import { toJson } from '../http/router.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const CHANGES_PATH = '/_derbynext/changes';

const KEEPALIVE_MS = 25_000;
const CHANNEL = 'derbynext_changes';

const MAX_SSE_BUFFER_BYTES = 512 * 1024;

interface ClientEntry { res: ServerResponse; changesOnly: boolean }
interface Group {
  race: RaceContext | undefined;
  clients: Set<ClientEntry>;
  pushing?: boolean;
  dirty?: boolean;
}

function safeSseWrite(res: ServerResponse, chunk: string): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.writableLength > MAX_SSE_BUFFER_BYTES) return;
  try {
    res.write(chunk);
  } catch {
    // Socket closed mid-write; 'close'/'error' listener cleans up
  }
}

export class ChangeFeed {
  /** The browsers listening, by race ('' locally). */
  readonly #groups = new Map<string, Group>();
  readonly #instanceId = randomUUID();
  #keepalive: NodeJS.Timeout | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #reconnectDelayMs = 1000;
  #listener: Client | null = null;
  #listening = false;
  #closed = false;
  #sequence = 0;
  #stateProvider?: () => Promise<unknown> | unknown;

  setStateProvider(provider: () => Promise<unknown> | unknown): void {
    this.#stateProvider = provider;
  }

  get clientCount(): number {
    let n = 0;
    for (const g of this.#groups.values()) n += g.clients.size;
    return n;
  }

  /** The browsers of the race this request (or timer) is for. */
  #group(create: boolean): Group | undefined {
    const race = currentRace();
    const key = race?.slug ?? '';
    let group = this.#groups.get(key);
    if (!group && create) this.#groups.set(key, group = { race, clients: new Set() });
    return group;
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer || this.clientCount === 0 || !hosted() || !postgresUrl()) return;
    const delay = this.#reconnectDelayMs;
    this.#reconnectDelayMs = Math.min(30_000, this.#reconnectDelayMs * 2);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (!this.#closed && this.clientCount > 0) this.#ensureListener();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #ensureListener(): void {
    if (this.#closed || this.#listening || !hosted() || !postgresUrl()) return;
    this.#listening = true;
    void (async () => {
      try {
        const { default: pg } = await import('pg');
        const client = new pg.Client({ connectionString: postgresUrl()! });
        const onDrop = () => {
          if (this.#listener === client) this.#listener = null;
          this.#listening = false;
          this.#scheduleReconnect();
        };
        client.on('error', onDrop);
        client.on('end', onDrop);
        client.on('notification', (msg) => {
          if (msg.channel !== CHANNEL || !msg.payload) return;
          try {
            const data = JSON.parse(msg.payload) as { instanceId?: string; slug?: string; action?: string };
            if (data.instanceId === this.#instanceId || !data.action) return;
            this.#deliver(this.#groups.get(data.slug ?? ''), data.action);
          } catch { /* ignore malformed */ }
        });
        await client.connect();
        await client.query(`LISTEN ${CHANNEL}`);
        if (this.#closed) {
          void client.end().catch(() => {});
          return;
        }
        this.#listener = client;
        this.#reconnectDelayMs = 1000;
      } catch {
        this.#listening = false;
        this.#scheduleReconnect();
      }
    })();
  }

  subscribe(req: IncomingMessage, res: ServerResponse, options: { changesOnly?: boolean } = {}): void {
    const changesOnly = Boolean(options.changesOnly);
    this.#ensureListener();
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-derbynext-route': 'node',
      'x-accel-buffering': 'no',
    });
    safeSseWrite(res, 'retry: 2000\n\n');
    const group = this.#group(true)!;
    const entry: ClientEntry = { res, changesOnly };
    group.clients.add(entry);
    this.#keepalive ??= setInterval(() => {
      for (const g of this.#groups.values()) for (const c of g.clients) safeSseWrite(c.res, ': keepalive\n\n');
    }, KEEPALIVE_MS);

    // fire-and-forget: full state snapshot only for authorized non-changesOnly clients
    if (!changesOnly) {
      void this.#pushState(group, (text) => safeSseWrite(res, text));
    }

    const drop = () => {
      group.clients.delete(entry);
      if (group.clients.size === 0) this.#groups.delete(group.race?.slug ?? '');
      if (this.clientCount === 0 && this.#keepalive) {
        clearInterval(this.#keepalive);
        this.#keepalive = undefined;
      }
    };
    req.on('close', drop);
    res.on('error', drop);
  }

  #deliver(group: Group | undefined, action: string): void {
    if (!group || group.clients.size === 0) return;
    const id = ++this.#sequence;
    const changeEvent = `id: ${id}\nevent: change\ndata: ${JSON.stringify({ action })}\n\n`;
    let wantsState = false;
    for (const c of group.clients) {
      safeSseWrite(c.res, changeEvent);
      if (!c.changesOnly) wantsState = true;
    }
    if (wantsState) {
      this.#scheduleGroupStatePush(group);
    }
  }

  /** Single-flight coalesced state broadcast per group: guarantees chronological order and bounds DB load. */
  #scheduleGroupStatePush(group: Group): void {
    if (group.pushing) {
      group.dirty = true;
      return;
    }
    group.pushing = true;
    void (async () => {
      try {
        do {
          group.dirty = false;
          if (this.#closed || group.clients.size === 0) break;
          await this.#pushState(group, (text) => {
            for (const c of group.clients) if (!c.changesOnly) safeSseWrite(c.res, text);
          });
        } while (group.dirty && !this.#closed && group.clients.size > 0);
      } finally {
        group.pushing = false;
      }
    })();
  }

  /** Tells every browser that an action happened, and pushes fresh state if available. */
  publish(action: string): void {
    const slug = currentRace()?.slug ?? '';
    this.#deliver(this.#group(false), action);
    if (hosted() && postgresUrl()) {
      const payload = JSON.stringify({ instanceId: this.#instanceId, slug, action });
      void serverPool().then((p) => p.query('SELECT pg_notify($1, $2)', [CHANNEL, payload])).catch(() => {});
    }
  }

  /** Reads the race's state and writes it as a state event; errors are ignored. */
  async #pushState(group: Group, write: (text: string) => void): Promise<void> {
    if (!this.#stateProvider) return;
    const provider = this.#stateProvider;
    try {
      const snapshot = group.race ? await withRace(group.race, async () => await provider()) : await provider();
      if (snapshot !== undefined && snapshot !== null) {
        write(`id: ${++this.#sequence}\nevent: state\ndata: ${toJson(snapshot)}\n\n`);
      }
    } catch {
      // e.g. no database yet
    }
  }

  close(): void {
    this.#closed = true;
    for (const g of this.#groups.values()) for (const c of g.clients) c.res.end();
    this.#groups.clear();
    if (this.#keepalive) clearInterval(this.#keepalive);
    this.#keepalive = undefined;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    if (this.#listener) {
      void this.#listener.end().catch(() => {});
      this.#listener = null;
    }
    this.#listening = false;
  }
}

export function isQuietAction(name: string, body: Buffer): boolean {
  if (name === 'timer-message') return /(?:^|&)message=HEARTBEAT(?:&|$)/.test(body.toString('latin1'));
  // Polls that say nothing changed
  return ['replay-message', 'replay.message', 'message.retrieve', 'role.login'].includes(name);
}
