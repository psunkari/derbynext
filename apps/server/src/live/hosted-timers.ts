// Hosted: a simulated timer for each race that has one switched on (a
// practice derby turns it on, as does Settings). Locally the server has one
// simulated timer, for its one race; a hosted server has many races, so this
// looks every few seconds for races whose settings say simulated-timer = 1
// and runs a SimulatedTimer for each, every tick inside that race's context
// (its database, time zone and live-update group).
//
// Several server instances would each run one: step 7 makes one instance per
// race the runner (an advisory lock), see claude/hosted-later.md.

import type { Client } from 'pg';
import { postgresUrl, raceForSlug, serverPool } from '../db/race-db.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import { type RaceContext, withRace } from '../http/race-context.ts';
import { type SimulatedTimer } from './simulated-timer.ts';

const TICK_MS = 250;
const LOOK_MS = 3000;

export class HostedSimulatedTimers {
  readonly #make: () => SimulatedTimer;
  readonly #folder: (slug: string) => Promise<string>;
  /** By race id: its address and timer; "stopping" ones tick once more to say the timer's gone. */
  readonly #timers = new Map<number, { slug: string; timer: SimulatedTimer; stopping?: boolean }>();
  #lockClient: Client | null = null;
  #tick: NodeJS.Timeout | null = null;
  #look: NodeJS.Timeout | null = null;
  #busy = false;

  /** make: a simulated timer whose race is the current race context's. */
  constructor(make: () => SimulatedTimer, folder: (slug: string) => Promise<string>) {
    this.#make = make;
    this.#folder = folder;
  }

  start(): void {
    this.#look ??= setInterval(() => {
      this.look().catch((err) => console.error('hosted timer look failed:', err));
    }, LOOK_MS);
    this.#look.unref();
    this.#tick ??= setInterval(() => {
      this.tick().catch((err) => console.error('hosted timer tick failed:', err));
    }, TICK_MS);
    this.#tick.unref();
  }

  stop(): void {
    if (this.#look) clearInterval(this.#look);
    if (this.#tick) clearInterval(this.#tick);
    this.#look = this.#tick = null;
    if (this.#lockClient) {
      void this.#lockClient.end().catch(() => {});
      this.#lockClient = null;
    }
  }

  async #tryLock(raceId: number): Promise<boolean> {
    const url = postgresUrl();
    if (!url) return true;
    if (!this.#lockClient) {
      const { default: pg } = await import('pg');
      const client = new pg.Client({ connectionString: url });
      client.on('error', () => { this.#lockClient = null; this.#timers.clear(); });
      await client.connect();
      this.#lockClient = client;
    }
    const r = await this.#lockClient.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [`sim:${raceId}`]);
    return Boolean((r.rows[0] as { locked?: boolean } | undefined)?.locked);
  }

  async #unlock(raceId: number): Promise<void> {
    if (!this.#lockClient) return;
    await this.#lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', [`sim:${raceId}`]).catch(() => {});
  }

  /** Which races have the simulated timer on now. */
  async look(): Promise<void> {
    const rows = (await (await serverPool()).query(
      `SELECT r.race_id, r.slug FROM ${DATA_SCHEMA}.raceinfo ri JOIN ${DATA_SCHEMA}.races r ON r.race_id = ri.race_id
       WHERE ri.itemkey = 'simulated-timer' AND ri.itemvalue = '1' AND r.slug IS NOT NULL`)).rows as { race_id: string; slug: string }[];
    const on = new Map(rows.map((r) => [Number(r.race_id), r.slug]));
    for (const [id, slug] of on) {
      const known = this.#timers.get(id);
      if (!known) {
        if (await this.#tryLock(id)) this.#timers.set(id, { slug, timer: this.#make() });
      } else {
        known.slug = slug;
        delete known.stopping;
      }
    }
    for (const [id, t] of this.#timers) if (!on.has(id)) t.stopping = true;
  }

  /** One step of every race's timer. */
  async tick(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      for (const [id, t] of [...this.#timers]) {
        const context = await this.#context(t.slug);
        if (context) await withRace(context, async () => await t.timer.tick());
        if (t.stopping || !context) {
          this.#timers.delete(id);
          await this.#unlock(id);
        }
      }
    } finally {
      this.#busy = false;
    }
  }

  async #context(slug: string): Promise<RaceContext | null> {
    const race = await raceForSlug(slug);
    if (!race) return null;
    return { slug, id: race.id, status: race.status, maxRacers: race.maxRacers, maxMediaMb: race.maxMediaMb,
      folder: await this.#folder(slug), ...(race.timeZone ? { timeZone: race.timeZone } : {}) };
  }

  /** Tests: the races with a timer running. */
  races(): string[] {
    return [...this.#timers.values()].map((t) => t.slug).sort();
  }
}
