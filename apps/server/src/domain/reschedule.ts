// Typed domain logic for ScheduleAdjuster:
// adjusts a round's unraced heats after racers leave or arrive, keeping
// already-raced heats, by injecting each new racer with the fewest added heats
// and the most even spread of matchups (lowest variance of how often each pair
// of racers meets).

import { Worker } from 'node:worker_threads';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { jsonEncode, JsonFloat } from '../http/derbynet-json.ts';
import { toIntOrZero } from './racers.ts';
import { countOneBits, departedRacerIds } from './schedule.ts';

const INJECTION_TIME_LIMIT = 10; // seconds

export type RacerId = number | string;
export type Heat = (RacerId | null)[];
export type Chart = (Heat | null)[];

/** A PHP number: int or float, which json_encode prints differently. */
export interface PNum {
  v: number;
  f: boolean;
}
const I = (v: number): PNum => ({ v, f: false });
const add = (a: PNum, b: PNum): PNum => ({ v: a.v + b.v, f: a.f || b.f });
const mul = (a: PNum, b: PNum): PNum => ({ v: a.v * b.v, f: a.f || b.f });
const div = (a: PNum, b: PNum): PNum => ({ v: a.v / b.v, f: a.f || b.f || a.v % b.v !== 0 });
const out = (n: PNum): number | JsonFloat => (n.f ? new JsonFloat(n.v) : n.v);

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

const hasRacer = (heat: Heat, id: RacerId | null): boolean =>
  id === null ? heat.includes(null) : heat.some((x) => x !== null && Number(x) === Number(id));

/** implode(' ', array_filter($a)) */
const implodeFiltered = (a: (number | null)[]): string =>
  a
    .filter((x): x is number => x !== null && x !== 0)
    .map((x) => String(x))
    .join(' ');

/** n_runs_per_lane(): heats per racer in one (populated) lane. */
export async function nRunsPerLane(db: TypedDb, roundid: number): Promise<number | null> {
  const lane = await db.value<number>('SELECT MIN(lane) FROM RaceChart WHERE roundid = :roundid', { roundid }) ?? null;
  if (lane === null) return null;
  const nracers =
    await db.value<number>('SELECT COUNT(DISTINCT racerid) FROM RaceChart WHERE roundid = :roundid AND lane = :lane', {
      roundid,
      lane,
    }) ?? 0;
  const nheats =
    await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND lane = :lane', {
      roundid,
      lane,
    }) ?? 0;
  return nracers === 0 ? null : Math.trunc(nheats / nracers); // PHP's intdiv fails on 0
}

export interface Proposal {
  score: PNum | null;
  injection_heats: (number | null)[];
  displacement_heats: (number | null)[];
}

export class ScheduleAdjuster {
  _db: TypedDb | null;
  readonly roundid: number;
  readonly nlanes: number;
  readonly laneMask: number;
  readonly nlanesUsable: number;
  readonly nRunsPerLane: number;
  readonly nowRunningRoundid: number | null;
  raceChart: Chart = [];
  heatNumbers: (number | null)[] = [];
  nheats: number | null = null;
  nheatsUnraced = 0;
  nheatsNew: number | null = null;
  _chartModified = false;
  _adjustmentFailed = false;
  hasByes = false;
  _byes: number[][] = [];
  _deadline = 0;
  _keepGoing = true;
  bestProposal: Proposal | null = null;
  nproposals: number | null = null;
  trace: unknown[] | null = null;
  readonly times = new Map<string, number | boolean>();
  readonly _time0: number;
  _injectionHeats: (number | null)[] = [];
  _displacementHeats: (number | null)[] = [];

  private constructor(db: TypedDb, settings: Settings, roundid: number, trace: boolean, nRunsPerLaneCount: number) {
    this._db = db;
    this._time0 = nowSeconds();
    this.roundid = roundid;
    this.nlanes = settings.laneCount();
    this.laneMask = settings.integer('unused-lane-mask', 0);
    this.nlanesUsable = this.nlanes - countOneBits(this.laneMask);
    this.nRunsPerLane = nRunsPerLaneCount;
    const rawRunningRoundid = settings.get('RoundID');
    this.nowRunningRoundid =
      rawRunningRoundid === undefined ? -1 : rawRunningRoundid === '' ? null : toIntOrZero(rawRunningRoundid);
  }

  /** An adjuster for a round, with its race chart read from the database. */
  static async load(db: TypedDb, settings: Settings, roundid: number, trace: boolean, nRunsPerLaneCount: number): Promise<ScheduleAdjuster> {
    const adj = new ScheduleAdjuster(db, settings, roundid, trace, nRunsPerLaneCount);
    await adj._loadRaceChart();
    adj.#countHeats(trace);
    return adj;
  }

  #countHeats(trace: boolean): void {
    let heatsRaced = 0;
    for (let h = 0; h < this.heatNumbers.length; ++h) {
      if (this.heatNumbers[h] !== null) {
        this.raceChart[h] = null;
        ++heatsRaced;
      }
    }
    this.nheats = this.raceChart.length;
    this.nheatsUnraced = this.nheats - heatsRaced;
    if (trace) this.trace = ['trace', this.toJson()];
    this.times.set('constructed', nowSeconds() - this._time0);
  }

  /** Everything but the database handle, for handing the search to a worker thread. */
  state(): Record<string, unknown> {
    const { _db, ...rest } = this as unknown as Record<string, unknown>;
    void _db;
    return rest;
  }

  static fromState(state: Record<string, unknown>): ScheduleAdjuster {
    return Object.assign(Object.create(ScheduleAdjuster.prototype) as ScheduleAdjuster, state, { _db: null });
  }

  /** to_json(): a snapshot (PHP copies arrays by value). */
  toJson(): Map<string, unknown> {
    return new Map<string, unknown>([
      ['roundid', this.roundid],
      ['nlanes', this.nlanes],
      ['lane_mask', this.laneMask],
      ['nlanes_usable', this.nlanesUsable],
      ['n_runs_per_lane', this.nRunsPerLane],
      // Racer ids as numbers (one added from a form arrives as text)
      ['race_chart', this.raceChart.map((h) => (h === null ? null : h.map((r) => (typeof r === 'string' && /^\d+$/.test(r) ? Number(r) : r))))],
      ['heat_numbers', [...this.heatNumbers]],
      ['nheats', this.nheats],
      ['nheats_unraced', this.nheatsUnraced],
      ['nheats_new', this.nheatsNew],
      ['has_byes', this.hasByes],
      [
        'best_proposal',
        this.bestProposal === null
          ? null
          : {
              score: this.bestProposal.score === null ? null : out(this.bestProposal.score),
              injection_heats: [...this.bestProposal.injection_heats],
              displacement_heats: [...this.bestProposal.displacement_heats],
            },
      ],
      ['nproposals', this.nproposals],
      [
        'trace',
        this.trace === null
          ? null
          : this.trace.map((t) =>
              t instanceof Map && t.has('proposal-score')
                ? new Map([['proposal-score', t.get('proposal-score') === null ? null : out(t.get('proposal-score') as PNum)]])
                : t,
            ),
      ],
      ['times', this.times.size ? new Map(this.times) : []],
    ]);
  }

  chartDebug(): (string | null)[] {
    return this.raceChart.map((ht) =>
      ht === null ? null : ht.map((r) => (r === null ? '-' : String(r))).join(' '),
    );
  }

  updatedRaceChart(): Chart | null {
    return !this._chartModified || this._adjustmentFailed ? null : this.raceChart;
  }

  /** Index: the heat number an already-raced heat should get; value: its current number. */
  renumberingMap(): (number | null)[] {
    const value: (number | null)[] = [];
    for (let h = 0; h < this.heatNumbers.length; ++h) {
      const fromheat = this.heatNumbers[h];
      if (fromheat === null || fromheat === h + 1) continue;
      const toheat = h + 1;
      while (toheat >= value.length) value.push(null);
      value[toheat] = fromheat;
      if (this.trace) this.trace.push(`Renumber heat ${fromheat} to be heat ${toheat}`);
    }
    if (this.trace) this.trace.push(['renumbering_map', [...value]]);
    return value;
  }

  async _loadRaceChart(): Promise<void> {
    for (const row of await this._db!.all<{ heat: number; lane: number; racerid: number; has_result: number }>(
      'SELECT heat, lane, racerid, (finishtime IS NOT NULL OR finishplace IS NOT NULL) AS has_result'
      + ' FROM RaceChart WHERE roundid = :roundid ORDER BY heat, lane',
      { roundid: this.roundid },
    )) {
      while (row.heat > this.raceChart.length) {
        this.raceChart.push(new Array<number | null>(this.nlanes).fill(null));
        this.heatNumbers.push(null);
      }
      if (row.has_result !== 0) this.heatNumbers[row.heat - 1] = row.heat;
      this.raceChart[row.heat - 1]![row.lane - 1] = row.racerid;
    }
    this._lookForByes(); // nheats isn't set yet, so this finds none
  }

  _lookForByes(): boolean {
    this.hasByes = false;
    this._byes = [];
    for (let lane = 0; lane < this.nlanes; ++lane) {
      this._byes[lane] = [];
      if ((this.laneMask & (1 << lane)) === 0) {
        for (let h = 0; this.nheats !== null && h < this.nheats; ++h) {
          const heat = this.raceChart[h];
          if (heat !== null && heat !== undefined && heat[lane] === null) {
            this._byes[lane].push(h);
            this.hasByes = true;
          }
        }
      }
    }
    return this.hasByes;
  }

  /**
   * compute_matchups() + compute_matchup_stats(): the variance of how often
   * each pair of racers meets (null with fewer than two racers). This runs for
   * every proposal, so it uses numeric keys; PHP's key order (first
   * appearance) is kept because it decides the order of float additions.
   */
  _matchupVariance(replacements: Map<number, Heat>): PNum | null {
    const matchups = new Map<number, Map<number, number>>();
    for (let h = 0; h < this.raceChart.length; ++h) {
      const heat = replacements.get(h) ?? this.raceChart[h];
      if (heat === null) continue; // PHP's foreach over null warns and does nothing
      for (const raw1 of heat) {
        if (raw1 === null) continue;
        const k1 = Number(raw1);
        let m = matchups.get(k1);
        if (!m) {
          m = new Map();
          matchups.set(k1, m);
        }
        for (const raw2 of heat) {
          if (raw2 === null) continue;
          const k2 = Number(raw2);
          if (k1 >= k2) continue;
          m.set(k2, (m.get(k2) ?? 0) + 1);
        }
      }
    }
    const nracers = matchups.size;
    if (nracers <= 1) return null;
    const pairs = I(nracers * (nracers - 1));
    let total = 0;
    for (const pairings of matchups.values()) for (const m of pairings.values()) total += 2 * m;
    const mean = div(I(total), pairs);
    let sigma2 = I(0);
    if (!mean.f) {
      let s2 = 0;
      for (const pairings of matchups.values()) for (const m of pairings.values()) s2 -= 2 * (2 * m * mean.v - m * m);
      sigma2 = I(s2);
    } else {
      let s2 = 0;
      for (const pairings of matchups.values()) for (const m of pairings.values()) s2 -= 2 * (2 * m * mean.v - m * m);
      sigma2 = { v: s2, f: true };
    }
    return add(mul(mean, mean), div(sigma2, pairs));
  }

  /** remove_departed(): racers no longer in the round's roster become byes. */
  async removeDeparted(): Promise<void> {
    const departed = await departedRacerIds(this._db!, this.roundid);
    for (const gone of departed) {
      this.hasByes = true;
      for (const heat of this.raceChart) {
        if (heat !== null && heat.length > 0) {
          for (let lane = 0; lane < this.nlanes; ++lane) {
            if (heat[lane] !== null && heat[lane] !== undefined && Number(heat[lane]) === gone) {
              heat[lane] = null;
              this._chartModified = true;
              if (this.trace) {
                this.trace.push(`Removed departed racer ${gone} from 0-based lane ${lane}`);
                this.trace.push(this.chartDebug());
              }
            }
          }
        }
      }
    }
    this._lookForByes();
  }

  async squeezeOutByes(setRacingOff: () => Promise<void>): Promise<void> {
    while (this._lookForByes()) {
      if (this.trace) this.trace.push('Squeezing out byes: ' + jsonEncode(this._byes));
      for (let lane = 0; lane < this.nlanes; ++lane) {
        if ((this.laneMask & (1 << lane)) === 0 && this._byes[lane].length === 0) {
          if (this.trace) this.trace.push(`No byes available for lane ${lane}`);
          return;
        }
      }
      if (!(await this._squeezeOutOneHeatOfByes(setRacingOff))) {
        if (this.trace) this.trace.push('squeeze_out_byes giving up.');
        return;
      }
    }
  }

  async _squeezeOutOneHeatOfByes(setRacingOff: () => Promise<void>): Promise<boolean> {
    for (let h = 0; h < this.nheats!; ++h) {
      const heat = this.raceChart[h];
      if (heat === null || heat.length === 0) continue; // already raced
      const relos: (number | null)[] = new Array(this.nlanes).fill(null);
      let plausible = true;
      for (let lane = 0; lane < this.nlanes; ++lane) {
        if ((this.laneMask & (1 << lane)) !== 0) {
          if (this.trace) this.trace.push(`Lane ${lane + 1} is masked out`);
          relos[lane] = null;
        } else {
          const candidate = heat[lane];
          relos[lane] = null;
          for (const bh of this._byes[lane]) {
            if (hasRacer(this.raceChart[bh]!, candidate)) {
              if (this.trace) {
                this.trace.push(
                  `Considering dissolving heat ${h}: Can't put racer ${candidate === null ? '' : candidate} in lane ${lane + 1}`
                    + ` of heat ${bh}: ${jsonEncode(this.raceChart[bh])}`,
                );
              }
              continue;
            }
            relos[lane] = bh;
            break;
          }
          if (relos[lane] === null) {
            plausible = false;
            break;
          }
        }
      }
      if (plausible) {
        if (this.trace) {
          this.trace.push(`Squeezing out heat ${h}: ${heat.map((r) => (r === null ? '' : String(r))).join(' ')}`);
        }
        for (let lane = 0; lane < this.nlanes; ++lane) {
          if (relos[lane] !== null && relos[lane] !== 0) {
            this.raceChart[relos[lane]!]![lane] = heat[lane];
          }
        }
        this.raceChart.splice(h, 1);
        this.heatNumbers.splice(h, 1);
        this._chartModified = true;
        --this.nheats!;
        --this.nheatsUnraced;
        if (this.nowRunningRoundid !== null && this.roundid === this.nowRunningRoundid) {
          await setRacingOff();
        }
        return true;
      }
    }
    return false;
  }

  /** inject_new_racer(): add one racer, n_runs_per_lane times. */
  injectNewRacer(racerid: RacerId): void {
    for (let run = 0; run < this.nRunsPerLane; ++run) {
      if (this.trace) this.trace.push(`Injecting for run ${run} of ${this.nRunsPerLane}`);
      this._addMinimalNewHeats();
      for (let extra = 0; extra < this.nlanesUsable; ++extra) {
        this.times.set(`run-${run}-extra-${extra}-start`, nowSeconds() - this._time0);
        this.bestProposal = null;
        this.nproposals = 0;
        this._injectOnce(racerid);
        if (this.bestProposal !== null || !this._keepGoing) {
          if (!this._keepGoing) this.times.set(`run-${run}-timed-out`, true);
          this.times.set(`run-${run}-injected`, nowSeconds() - this._time0);
          break;
        }
        if (this.trace) this.trace.push(`* Trying again after ${extra} extra heat(s)`);
        this.raceChart.push(new Array<RacerId | null>(this.nlanes).fill(null));
        ++this.nheats!;
        ++this.nheatsNew!;
      }
      if (this.bestProposal !== null) {
        this.raceChart = this._makeNewInjectionRaceChart(
          this.bestProposal.injection_heats,
          this.bestProposal.displacement_heats,
          racerid,
        );
        this._chartModified = true;
        this.times.set(`run-${run}-racechart`, nowSeconds() - this._time0);
      } else {
        this._adjustmentFailed = true;
        if (this.trace) this.trace.push('Adjustment failed.');
      }
    }
  }

  _addMinimalNewHeats(): void {
    this.nheatsNew = Math.max(this.hasByes ? 0 : 1, this.nlanesUsable - this.nheatsUnraced);
    if (this.trace) this.trace.push(`Minimum ${this.nheatsNew} new heats`);
    for (let h = 0; h < this.nheatsNew; ++h) {
      this.raceChart.push(new Array<RacerId | null>(this.nlanes).fill(null));
      ++this.nheats!;
    }
  }

  _injectOnce(racerid: RacerId): void {
    this._deadline = nowSeconds() + Math.trunc(INJECTION_TIME_LIMIT / this.nRunsPerLane);
    this._keepGoing = true;
    this.bestProposal = null;
    this._injectionHeats = new Array<number | null>(this.nlanes).fill(null);
    this._displacementHeats = new Array<number | null>(this.nlanes).fill(null);
    this._injectAtLane(racerid, 0);
  }

  _injectAtLane(racerid: RacerId, lane: number): void {
    if (this.trace) this.trace.push(`inject_new_racer_at_lane ${lane}: ${implodeFiltered(this._injectionHeats)}`);
    if (nowSeconds() > this._deadline) {
      this._keepGoing = false;
      return;
    }
    if (lane >= this.nlanes) {
      if (this.trace) this.trace.push(`Proposal! ${implodeFiltered(this._injectionHeats)}`);
      this._considerProposal(racerid);
    } else if ((this.laneMask & (1 << lane)) !== 0) {
      this._injectionHeats[lane] = null;
      this._displacementHeats[lane] = null;
      if (this.trace) this.trace.push(`decline masked lane ${lane}`);
      this._injectAtLane(racerid, 1 + lane);
    } else {
      for (let heat = 0; heat < this.nheats!; ++heat) {
        if (!this._keepGoing) return;
        this._injectAtLaneInHeat(racerid, lane, heat);
      }
    }
  }

  _injectAtLaneInHeat(racerid: RacerId, lane: number, heat: number): void {
    if (nowSeconds() > this._deadline) {
      this._keepGoing = false;
      return;
    }
    const row = this.raceChart[heat];
    if (row === null || hasRacer(row, racerid) || this._injectionHeats.includes(heat)) {
      if (this.trace) {
        const reason =
          row === null
            ? 'heat finished'
            : hasRacer(row, racerid)
              ? 'new racer already present'
              : 'new racer already injected';
        this.trace.push(
          `Reject heat ${heat} for lane ${lane} because ${reason}: ${implodeFiltered(this._injectionHeats)}`,
        );
      }
      return;
    }
    const displaced = row[lane];
    this._injectionHeats[lane] = heat;
    if (displaced === null) {
      this._injectAtLane(racerid, 1 + lane);
    } else {
      for (let dheat = this.nheats! - this.nheatsNew!; dheat < this.nheats!; ++dheat) {
        if (nowSeconds() > this._deadline) this._keepGoing = false;
        if (!this._keepGoing) return; // out of time: the whole search stops
        const drow = this.raceChart[dheat];
        if (drow !== null && !hasRacer(drow, displaced)) {
          if (this.trace) {
            this.trace.push(
              `Displace racer ${displaced} to heat ${dheat} for lane ${lane}: ${implodeFiltered(this._injectionHeats)}`,
            );
          }
          this._displacementHeats[lane] = dheat;
          drow[lane] = displaced;
          this._injectAtLane(racerid, 1 + lane);
          drow[lane] = null;
          this._displacementHeats[lane] = null;
        } else if (this.trace) {
          this.trace.push(
            `Can't displace racer ${displaced} to heat ${dheat} for lane ${lane}: ${implodeFiltered(this._injectionHeats)}`,
          );
        }
      }
    }
    this._injectionHeats[lane] = null;
  }

  _considerProposal(racerid: RacerId): void {
    const s0 = nowSeconds();
    const score = this._matchupVariance(this._makeReplacementHeats(racerid));
    if (nowSeconds() - s0 > 1) this.times.set('scoring', nowSeconds() - s0);
    if (this.trace) this.trace.push(new Map([['proposal-score', score]]));
    const best = this.bestProposal;
    // PHP compare(null, x) treats null as 0
    if (best === null || (best.score?.v ?? 0) > (score?.v ?? 0)) {
      this.bestProposal = {
        score,
        injection_heats: [...this._injectionHeats],
        displacement_heats: [...this._displacementHeats],
      };
      if (this.trace) this.trace.push('selected');
      if ((score?.v ?? 0) === 0) this._keepGoing = false;
    }
    this.nproposals = (this.nproposals ?? 0) + 1;
    if (nowSeconds() > this._deadline) this._keepGoing = false;
  }

  _makeNewInjectionRaceChart(
    injection: (number | null)[],
    displacement: (number | null)[],
    racerid: RacerId,
  ): Chart {
    const chart: Chart = this.raceChart.map((h) => (h === null ? null : [...h]));
    for (let lane = 0; lane < this.nlanes; ++lane) {
      const inj = injection[lane];
      if (inj === null) continue;
      const dis = displacement[lane];
      if (dis !== null) chart[dis]![lane] = chart[inj]![lane];
      chart[inj]![lane] = racerid;
    }
    return chart;
  }

  _makeReplacementHeats(racerid: RacerId): Map<number, Heat> {
    const replacements = new Map<number, Heat>();
    for (let lane = 0; lane < this.nlanes; ++lane) {
      const inj = this._injectionHeats[lane];
      if (inj === null) continue;
      const heat = [...this.raceChart[inj]!];
      heat[lane] = racerid;
      replacements.set(inj, heat);
    }
    return replacements;
  }
}

/** update_race_chart(): rewrite the unraced heats and renumber raced ones. */
export async function updateRaceChart(db: TypedDb, roundid: number, chart: Chart, map: (number | null)[]): Promise<void> {
  await db.run('DELETE FROM RaceChart WHERE roundid = :roundid AND finishtime IS NULL AND finishplace IS NULL', { roundid });
  let more = true;
  while (more) {
    more = false;
    for (let h = 1; h < map.length; ++h) {
      const from = map[h];
      if (from === null) continue;
      if (from < map.length && map[from] !== null) {
        more = true;
      } else {
        await db.run('UPDATE RaceChart SET heat = :toheat WHERE roundid = :roundid AND heat = :fromheat', {
          roundid,
          fromheat: from,
          toheat: h,
        });
        map[h] = null;
      }
    }
  }
  const classid = await db.value<number>('SELECT classid FROM Rounds WHERE roundid = :roundid', { roundid }) ?? null;
  for (let h = 0; h < chart.length; ++h) {
    const heat = chart[h];
    if (heat === null) continue;
    for (let lane = 0; lane < heat.length; ++lane) {
      if (heat[lane] !== null) {
        await db.run(
          'INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, :heat, :lane, :racerid, :classid)',
          { roundid, heat: h + 1, lane: lane + 1, racerid: heat[lane], classid },
        );
      }
    }
  }
}

/** Set by scripts/build.ts in single-file builds. */
declare const DERBYNEXT_RESCHEDULE_WORKER: string | undefined;

/**
 * Injects racers in a worker thread. With a limit, racers are only started
 * while fewer than `limit` seconds have passed since `since` (DerbyNet's
 * overall limit); the result lists the racers that were attempted.
 */
export function injectInWorker(
  adj: ScheduleAdjuster,
  racerids: RacerId[],
  limit: number | null,
  since: number,
): Promise<{ adjuster: ScheduleAdjuster; attempted: RacerId[] }> {
  return new Promise((resolve, reject) => {
    const workerData = { state: adj.state(), racerids, limit, since };
    // A single-file build has no worker file beside it: the build embeds the
    // bundled worker as source text instead.
    const worker =
      typeof DERBYNEXT_RESCHEDULE_WORKER === 'string'
        ? new Worker(DERBYNEXT_RESCHEDULE_WORKER, { eval: true, workerData })
        : new Worker(new URL('../derbynet/reschedule-worker.ts', import.meta.url), { workerData });
    worker.once('message', (msg: { state: Record<string, unknown>; attempted: RacerId[] }) => {
      const adjuster = ScheduleAdjuster.fromState(msg.state);
      adjuster._db = adj._db;
      resolve({ adjuster, attempted: msg.attempted });
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`reschedule worker exited with ${code}`));
    });
  });
}
