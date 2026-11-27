// DerbyNet's standings engine, typed against TypedDb + Settings.
//
// Every racer's result in every round is summarized and ranked (one SQL
// query), then each result is placed on "ladders": standings within the
// round, within the round's subgroup, in the qualifying standings of any
// aggregate class it rolls up to, and in the full field. Ties share a rung.

import type { Settings } from '../db/settings.ts';
import type { Dialect, TypedDb } from '../db/typed-db.ts';
import { useGroups, useSubgroups } from './groups.ts';

export const stkeyRound = (roundid: number | string): string => `st-r${roundid}`;
export const stkeyQual = (classid: number | string): string => `st-q${classid}`;
export const stkeyRoundSubgroup = (roundid: number | string, rankid: number | string): string =>
  `st-rr${roundid}-${rankid}`;
export const stkeyFullField = (): string => 'st-ff';

function parseNumericSetting(settings: Settings, key: string, fallback: string): number {
  const raw = settings.string(key, fallback);
  return raw.trim() === '' ? Number.NaN : Number(raw);
}

/** sql_scoring_expression() for SQLite. */
export function sqlScoringExpression(settings: Settings, finishtime: string, finishplace: string, dialect: Dialect = 'sqlite'): string {
  // A double on both databases (on Postgres, 1.0 is a decimal)
  const finish = settings.boolean('use-points') ? `CAST(${finishplace} AS DOUBLE PRECISION)` : finishtime;
  // SQLite adds doubles with compensated (Kahan-Babuska-Neumaier) summation; on Postgres,
  // sqlite_sum() adds them the same way, to the same last digit
  const sum = dialect === 'postgres' ? `sqlite_sum(${finish})` : `SUM(${finish})`;
  const scoring = parseNumericSetting(settings, 'scoring', '0');
  if (scoring === 0) return `${sum}/COUNT(*)`;
  if (scoring === 1) {
    return `CASE COUNT(*) WHEN 1 THEN MAX(${finish}) ELSE (${sum} - MAX(${finish}))/(COUNT(*) - 1) END`;
  }
  if (scoring === 2) return `MIN(${finish})`;
  return 'UNKNOWN_SCORING_METHOD';
}

/** unfinished_rounds(): roundid -> classid for rounds with no heats or with unraced heats. */
export async function unfinishedRounds(db: TypedDb): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  for (const row of await db.all<{ roundid: number; classid: number }>(
    'SELECT roundid, classid FROM Rounds'
    + ' WHERE NOT EXISTS(SELECT 1 FROM RaceChart WHERE RaceChart.roundid = Rounds.roundid)'
    + ' OR EXISTS(SELECT 1 FROM RaceChart WHERE RaceChart.roundid = Rounds.roundid'
    + '             AND racerid IS NOT NULL AND finishtime IS NULL AND finishplace IS NULL)'
    + ' ORDER BY roundid',
  )) {
    result.set(String(row.roundid), row.classid);
  }
  return result;
}

/** StandingsTracker: builds one ladder, given scores in best-to-worst order. */
class StandingsTracker {
  #lastScore = -1;
  #count = 0;
  result: number[][] = [];

  count(): number {
    return this.#count;
  }

  addEntry(score: number | null, racerid: number): number {
    ++this.#count;
    const s = score ?? 0;
    let place: number;
    if (s <= this.#lastScore) {
      // A tie with the previous entry
      place = this.result.length - 1;
      this.result[place].push(racerid);
    } else {
      while (this.result.length < this.#count - 1) this.result.push([]);
      this.result.push([racerid]);
      place = this.#count - 1;
    }
    this.#lastScore = s;
    return place;
  }
}

export interface ClassDetail {
  classid: number | undefined;
  class: string | undefined;
  constituents: string[];
  rankids: string[];
  rolls_up_to: number[];
  rounds: { roundid: number; round: number }[];
}

export type SummaryRow = {
  roundid: number;
  round_classid: number;
  round: number;
  racerid: number;
  firstname: string;
  lastname: string;
  carnumber: number;
  carname: string | null;
  classid: number;
  class: string;
  rankid: number;
  rank: string;
  base: number;
  score: number | null;
  avg: number | null;
  best: number | null;
  worst: number | null;
  /** standings key -> place: 1-based, or "T<n>" for a tie */
  outcome?: Map<string, number | string>;
  nonfinal?: boolean;
};

export interface ClassEntry {
  class: string;
  constituents: string[];
  'constituent-ranks': string[];
  ntrophies: number | null;
  seq: number;
}

export interface RankEntry {
  class: string;
  classid: number;
  rank: string;
  rankid: number;
  ntrophies: number | null;
  seq: number;
}

/** classes_and_ranks(): classes and ranks in display order. */
export async function classesAndRanks(db: TypedDb): Promise<{
  classes: Map<string, ClassEntry>;
  classseq: number[];
  ranks: Map<string, RankEntry>;
  rankseq: number[];
}> {
  const classes = new Map<string, ClassEntry>();
  const classseq: number[] = [];
  const ranks = new Map<string, RankEntry>();
  const rankseq: number[] = [];
  for (const row of await db.all<{
    classid: number;
    class: string;
    rankid: number | null;
    rank: string | null;
    constituents: string | null;
    ntrophies: number | null;
    rankids: string | null;
    rank_ntrophies: number | null;
  }>(
    'SELECT Classes.classid, class, rankid, rank, constituents, Classes.ntrophies AS ntrophies, rankids,'
    + ' Ranks.ntrophies AS rank_ntrophies FROM Classes LEFT JOIN Ranks ON Classes.classid = Ranks.classid'
    + ' ORDER BY Classes.sortorder, Ranks.sortorder, class, rank, Classes.classid, Ranks.rankid',
  )) {
    const classKey = String(row.classid);
    if (!classes.has(classKey)) {
      classseq.push(row.classid);
      classes.set(classKey, {
        class: row.class,
        constituents: (row.constituents ?? '').split(',').filter((x) => x.length > 0),
        'constituent-ranks': (row.rankids ?? '').split(',').filter((x) => x.length > 0),
        ntrophies: row.ntrophies,
        seq: classseq.length,
      });
    }
    if (row.rankid !== null && row.rankid !== undefined) {
      rankseq.push(row.rankid);
      ranks.set(String(row.rankid), {
        class: row.class,
        classid: row.classid,
        rank: row.rank ?? '',
        rankid: row.rankid,
        ntrophies: row.rank_ntrophies,
        seq: rankseq.length,
      });
    }
  }
  return { classes, classseq, ranks, rankseq };
}

export class StandingsOracle {
  readonly usePoints: boolean;
  useGroups!: boolean;
  readonly useSubgroups: boolean;
  readonly fullFieldCalc: number;
  classseq!: number[];
  ranks!: Map<string, RankEntry>;
  rankseq!: number[];
  readonly classDetails = new Map<string, ClassDetail>();
  unfinished!: Map<string, number>;
  resultSummary!: SummaryRow[];
  readonly allStandings = new Map<string, number[][]>();
  readonly catalogCounts = new Map<string, number>();

  private constructor(settings: Settings) {
    this.usePoints = settings.boolean('use-points');
    this.useSubgroups = useSubgroups(settings);
    this.fullFieldCalc = parseNumericSetting(settings, 'full-field-calc', '0');
  }

  /** Every group's and subgroup's standings, worked out from the race as it is now. */
  static async load(db: TypedDb, settings: Settings): Promise<StandingsOracle> {
    const o = new StandingsOracle(settings);
    o.useGroups = await useGroups(db);
    const cr = await classesAndRanks(db);
    o.classseq = cr.classseq;
    o.ranks = cr.ranks;
    o.rankseq = cr.rankseq;
    await o.#makeClassDetails(db);
    o.#addRollsUpToRelation();
    await o.#addRoundsByClass(db);
    o.unfinished = await unfinishedRounds(db);
    o.resultSummary = await o.#makeResultSummary(db, settings);
    o.#computeAllStandings();
    return o;
  }

  #detail(classid: number | string): ClassDetail {
    const key = String(classid);
    let d = this.classDetails.get(key);
    if (!d) {
      d = { classid: undefined, class: undefined, constituents: [], rankids: [], rolls_up_to: [], rounds: [] };
      this.classDetails.set(key, d);
    }
    return d;
  }

  async #makeClassDetails(db: TypedDb): Promise<void> {
    for (const row of await db.all<{
      classid: number;
      class: string;
      constituents: string | null;
      rankids: string | null;
    }>('SELECT classid, class, constituents, rankids FROM Classes ORDER BY classid')) {
      this.classDetails.set(String(row.classid), {
        classid: row.classid,
        class: row.class,
        constituents: (row.constituents ?? '').split(',').filter((x) => x.length > 0),
        rankids: (row.rankids ?? '').split(',').filter((x) => x.length > 0),
        rolls_up_to: [],
        rounds: [],
      });
    }
  }

  #addRollsUpToRelation(): void {
    for (const [classid, d] of this.classDetails) {
      const cid = Number(classid);
      for (const c of d.constituents) this.#detail(c).rolls_up_to.push(cid);
    }
    // Propagate across non-racing aggregates. (PHP runs this before rounds
    // are added, so every class counts as non-racing here; kept as-is.)
    let repeat: boolean;
    do {
      repeat = false;
      for (const d of this.classDetails.values()) {
        for (const c of [...d.rolls_up_to]) {
          const cd = this.#detail(c);
          if (cd.rounds.length === 0) {
            for (const q of cd.rolls_up_to) {
              if (!d.rolls_up_to.includes(q)) {
                d.rolls_up_to.push(q);
                repeat = true;
              }
            }
          }
        }
      }
    } while (repeat);
  }

  async #addRoundsByClass(db: TypedDb): Promise<void> {
    for (const row of await db.all<{ roundid: number; classid: number; round: number }>(
      'SELECT roundid, classid, round FROM Rounds ORDER BY round DESC',
    )) {
      this.#detail(row.classid).rounds.push({ roundid: row.roundid, round: row.round });
    }
  }

  async #makeResultSummary(db: TypedDb, settings: Settings): Promise<SummaryRow[]> {
    const scoringExpr = sqlScoringExpression(settings, 'finishtime', 'finishplace', db.dialect);
    const rawExpr = this.usePoints ? 'finishplace' : 'finishtime';
    let avgExpr: string;
    if (this.usePoints) {
      const scoring = parseNumericSetting(settings, 'scoring', '0');
      const lanes1 = 1 + settings.laneCount();
      if (scoring === 0) avgExpr = `${lanes1} * COUNT(*) - SUM(finishplace)`;
      else if (scoring === 1) avgExpr = `${lanes1} * (COUNT(*) - 1) - (SUM(finishplace) - MAX(finishplace))`;
      else avgExpr = `${lanes1} - MIN(finishplace)`;
    } else {
      avgExpr = scoringExpr;
    }
    return await db.all<SummaryRow>(
      'SELECT Rounds.roundid, Rounds.classid as round_classid, Rounds.round,'
      + ' RegistrationInfo.racerid, firstname, lastname, carnumber, carname,'
      + ' RegistrationInfo.classid, class, RegistrationInfo.rankid, rank,'
      + ` COUNT(*) AS base, ${scoringExpr} AS score, ${avgExpr} AS avg,`
      + ` MIN(${rawExpr}) AS best, MAX(${rawExpr}) AS worst`
      + ' FROM RegistrationInfo INNER JOIN RaceChart ON RaceChart.racerid = RegistrationInfo.racerid'
      + ' INNER JOIN Rounds ON RaceChart.roundid = Rounds.roundid'
      + ' INNER JOIN Roster ON Roster.roundid = Rounds.roundid AND Roster.racerid = RaceChart.racerid'
      + ' INNER JOIN Classes ON RegistrationInfo.classid = Classes.classid'
      + ' INNER JOIN Ranks ON RegistrationInfo.rankid = Ranks.rankid'
      + ' WHERE passedinspection = 1 AND exclude = 0'
      + ' AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)'
      + ' GROUP BY Rounds.roundid, RegistrationInfo.racerid,'
      + '          RegistrationInfo.classid, Rounds.classid, class,'
      + '          RegistrationInfo.rankid, rank, firstname, lastname, carnumber, carname, Rounds.round'
      + ` ORDER BY ${scoringExpr}, lastname, firstname`,
    );
  }

  #computeAllStandings(): void {
    const trackers = new Map<string, StandingsTracker>();
    const addOutcome = (key: string, row: SummaryRow) => {
      let t = trackers.get(key);
      if (!t) {
        t = new StandingsTracker();
        trackers.set(key, t);
      }
      row.outcome!.set(key, t.addEntry(row.score, row.racerid));
    };

    for (const row of this.resultSummary) {
      row.outcome = new Map();
      addOutcome(stkeyRound(row.roundid), row);
      if (!this.unfinished.has(String(row.roundid))) {
        const cl = this.#detail(row.round_classid);
        if (cl.rounds.length > 0 && row.roundid === cl.rounds[0].roundid) {
          // The class's final round: counts toward class standings and beyond
          if (this.useSubgroups) addOutcome(stkeyRoundSubgroup(row.roundid, row.rankid), row);
          for (const r of cl.rolls_up_to) {
            const rcl = this.#detail(r);
            if (rcl.rankids.length === 0 || rcl.rankids.some((x) => Number(x) === row.rankid)) {
              addOutcome(stkeyQual(r), row);
            }
          }
          addOutcome(stkeyFullField(), row);
        } else {
          row.nonfinal = true;
          if (this.useSubgroups) addOutcome(stkeyRoundSubgroup(row.roundid, row.rankid), row);
        }
      }
    }

    for (const [key, t] of trackers) {
      this.allStandings.set(key, t.result);
      this.catalogCounts.set(key, t.count());
    }
    for (const row of this.resultSummary) {
      for (const [key, place] of row.outcome!) {
        const p = place as number;
        row.outcome!.set(key, this.allStandings.get(key)![p].length > 1 ? `T${p + 1}` : p + 1);
      }
    }
  }

  hasFullFieldStandings(): boolean {
    return this.fullFieldCalc === 0;
  }

  awardLadderFullField(): number[][] {
    return this.allStandings.get(stkeyFullField()) ?? [];
  }

  awardLadderClass(classid: number | string): number[][] {
    const rounds = this.classDetails.get(String(classid))?.rounds ?? [];
    // Scoring (final) round is listed first
    const key = rounds.length > 0 ? stkeyRound(rounds[0].roundid) : stkeyQual(classid);
    return this.allStandings.get(key) ?? [];
  }

  awardLadderSubgroup(rankid: number | string): number[][] {
    const classid = this.ranks.get(String(rankid))?.classid ?? null;
    if (classid === null) return [];
    const rounds = this.classDetails.get(String(classid))?.rounds ?? [];
    if (rounds.length === 0) return [];
    return this.allStandings.get(stkeyRoundSubgroup(rounds[0].roundid, rankid)) ?? [];
  }

  highestRound(classid: number | string): number | null {
    for (const r of this.#detail(classid).rounds) {
      if (!this.unfinished.has(String(r.roundid))) return r.roundid;
    }
    return null;
  }

  classKey(classid: number | string): string | null {
    const roundid = this.highestRound(classid);
    if (roundid !== null && roundid !== 0) return stkeyRound(roundid);
    if (this.#detail(classid).constituents.length > 0) return stkeyQual(classid);
    return null;
  }

  rankKey(rankid: number | string): string | null {
    const classid = this.ranks.get(String(rankid))?.classid ?? null;
    if (classid === null) return null;
    const roundid = this.highestRound(classid);
    return roundid !== null && roundid !== 0 ? stkeyRoundSubgroup(roundid, rankid) : null;
  }
}
