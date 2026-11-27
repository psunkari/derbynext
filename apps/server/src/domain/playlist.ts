// Rosters, new rounds, and playlist progression when a round finishes.

import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import type { RunningRound } from '../db/types.ts';
import { useGroups } from './groups.ts';
import { recordAction } from './racers.ts';
import { scheduleOneRound, SQL_DEPARTED } from './schedule.ts';
import { classesAndRanks, StandingsOracle } from './standings.ts';

export interface JsonSink {
  set(key: string, value: unknown): void;
  failure(code: string, description: string): void;
}

export const NO_JSON: JsonSink = { set() {}, failure() {} };

export interface PlaylistRow extends Record<string, unknown> {
  entryid?: number;
  seq: number;
  classid: number;
  round: number;
  roundid?: number | null;
  n_times_per_lane: number;
  bucketed: number;
  bucket_limit: number;
  sceneid_at_finish: number;
  continue_racing: number;
}

export async function playlistEntryFor(db: TypedDb, roundid: number | string): Promise<PlaylistRow | undefined> {
  return await db.one<PlaylistRow>(
    'SELECT * FROM Playlist INNER JOIN Rounds USING (classid, round) WHERE roundid = :roundid',
    { roundid },
  );
}

export async function playlistEntryAfter(db: TypedDb, seq: number | null): Promise<PlaylistRow | undefined> {
  return await db.one<PlaylistRow>(
    'SELECT * FROM Playlist WHERE seq = (SELECT MIN(seq) FROM Playlist WHERE seq > :seq)',
    { seq },
  );
}

export async function firstPlaylistEntry(db: TypedDb): Promise<PlaylistRow | undefined> {
  return await db.one<PlaylistRow>(
    'SELECT roundid, Playlist.* FROM Playlist LEFT OUTER JOIN Rounds USING (classid, round)'
    + ' WHERE (roundid IS NULL'
    + '   OR NOT EXISTS(SELECT 1 FROM RaceChart WHERE roundid = Rounds.roundid)'
    + '   OR EXISTS(SELECT 1 FROM RaceChart WHERE roundid = Rounds.roundid'
    + '            AND finishtime IS NULL AND finishplace IS NULL))'
    + ' ORDER BY seq',
  );
}

export async function makeNewRound(db: TypedDb, classid: number, roundno: number): Promise<number> {
  await db.run('INSERT INTO Rounds(classid, round, phase, charttype) VALUES(:classid, :roundno, 0, 0)', {
    classid,
    roundno,
  });
  const roundid = (await db.value<number>(
    'SELECT roundid FROM Rounds WHERE round = :roundno AND classid = :classid',
    { classid, roundno },
  ))!;
  await recordAction(db, { action: 'round.*create', roundid, classid, round: roundno });
  return roundid;
}

export interface Finalist {
  racerid: number;
  score: number;
}

function calculateRosterFromKeys(
  oracle: StandingsOracle,
  bucketKeys: (string | null)[],
  bucketNames: (string | null)[],
  multiplier: number,
  bucketLimit: number,
): [Finalist[], string[]] {
  const buckets: { racerid: number; score: number }[][] = bucketKeys.map(() => []);
  for (const row of oracle.resultSummary) {
    for (const key of row.outcome!.keys()) {
      const bucketno = bucketKeys.findIndex((k) => k === key);
      if (bucketno >= 0) {
        const bucket = buckets[bucketno * multiplier];
        const n = bucket.length;
        const score = row.score ?? 0;
        if (n < bucketLimit || (n > 0 && bucket[n - 1].score >= score)) {
          bucket.push({ racerid: row.racerid, score });
        }
        break;
      }
    }
  }
  const finalists: Finalist[] = [];
  const concerns: string[] = [];
  buckets.forEach((b, i) => {
    if (b.length < bucketLimit) {
      concerns.push(b.length === 0
        ? `There are no eligible ${bucketNames[i] ?? ''} racer(s).`
        : `There are only ${b.length} eligible ${bucketNames[i] ?? ''} racer(s).`);
    }
    for (const racer of b) finalists.push({ racerid: racer.racerid, score: racer.score });
  });
  return [finalists, concerns];
}

export async function calculateRosterFromClasses(
  db: TypedDb,
  classids: (string | number)[],
  bucketed: boolean | number,
  bucketLimit: number,
) {
  const oracle = await StandingsOracle.load(db, await Settings.load(db));
  const { classes } = await classesAndRanks(db);
  return calculateRosterFromKeys(
    oracle,
    classids.map((c) => oracle.classKey(c)),
    classids.map((c) => classes.get(String(c))?.class ?? null),
    bucketed ? 1 : 0,
    bucketLimit,
  );
}

export async function calculateRosterFromSubgroups(
  db: TypedDb,
  rankids: (string | number)[],
  bucketed: boolean | number,
  bucketLimit: number,
) {
  const oracle = await StandingsOracle.load(db, await Settings.load(db));
  const { ranks } = await classesAndRanks(db);
  return calculateRosterFromKeys(
    oracle,
    rankids.map((r) => oracle.rankKey(r)),
    rankids.map((r) => ranks.get(String(r))?.rank ?? null),
    bucketed ? 1 : 0,
    bucketLimit,
  );
}

export async function calculateRosterFollowOnRound(
  db: TypedDb,
  classid: number,
  bucketed: boolean | number,
  bucketLimit: number,
) {
  if (!bucketed) return await calculateRosterFromClasses(db, [classid], bucketed, bucketLimit);
  const rankids = (await db.all<{ rankid: number }>('SELECT rankid FROM Ranks WHERE classid = :classid', { classid }))
    .map((r) => r.rankid);
  return await calculateRosterFromSubgroups(db, rankids, bucketed, bucketLimit);
}

export async function writeRosterEntries(db: TypedDb, roundid: number, classid: number, finalists: Finalist[]): Promise<void> {
  for (const racer of finalists) {
    await db.run('INSERT INTO Roster(roundid, classid, racerid) VALUES(:roundid, :classid, :racerid)', {
      roundid,
      classid,
      racerid: racer.racerid,
    });
  }
}

export interface PlaylistHooks {
  db: TypedDb;
  json: JsonSink;
  setRacingState(on: number): Promise<boolean>;
  advanceTo(roundid: number, heat: number | null): Promise<boolean>;
}

export async function activatePlaylistEntry(h: PlaylistHooks, entry: PlaylistRow): Promise<boolean> {
  const { db } = h;
  const settings = await Settings.load(db);
  let roundid = await db.value<number>(
    'SELECT roundid FROM Rounds WHERE classid = :classid AND round = :round',
    { classid: entry.classid, round: entry.round },
  );
  if (!roundid) roundid = await makeNewRound(db, entry.classid, entry.round);

  if ((await db.value<number>('SELECT COUNT(*) FROM Roster WHERE roundid = :roundid', { roundid }) ?? 0) === 0) {
    let result: [Finalist[], string[]];
    if (entry.round === 1) {
      const row = await db.one<{ constituents: string | null; rankids: string | null }>(
        'SELECT constituents, rankids FROM Classes WHERE classid = :classid',
        { classid: entry.classid },
      );
      const constituents = row?.constituents ?? '';
      const rankids = row?.rankids ?? '';
      result = !rankids
        ? await calculateRosterFromClasses(db, constituents.split(','), entry.bucketed, entry.bucket_limit)
        : await calculateRosterFromSubgroups(db, rankids.split(','), entry.bucketed, entry.bucket_limit);
    } else {
      result = await calculateRosterFollowOnRound(db, entry.classid, entry.bucketed, entry.bucket_limit);
    }
    h.json.set('finalists', result[0]);
    await writeRosterEntries(db, roundid, entry.classid, result[0]);
  }

  if (entry.n_times_per_lane > 0
      && (await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid', { roundid }) ?? 0) === 0) {
    const nlanes = settings.laneCount();
    if (nlanes > 0) await scheduleOneRound(db, settings, roundid, nlanes, entry.n_times_per_lane, h.json);
  }

  const heat = await db.value<number>(
    "SELECT MIN(heat) FROM RaceChart WHERE roundid = :roundid AND (completed IS NULL OR completed = '')",
    { roundid },
  ) ?? null;
  return h.advanceTo(roundid, heat);
}

async function roundIsCompleted(db: TypedDb, roundid: number): Promise<boolean> {
  return (await db.value<number>(
    "SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND (completed IS NULL OR completed = '')",
    { roundid },
  ) ?? 0) === 0;
}

export async function performPlaylistAfterRound(h: PlaylistHooks, roundid: number): Promise<void> {
  const { db } = h;
  const settings = await Settings.load(db);
  if (settings.boolean('use-master-sched')) return;
  const entry = await playlistEntryFor(db, roundid);
  const after = await playlistEntryAfter(db, entry ? entry.seq : null);
  if (after) {
    const newRoundid = await db.value<number>(
      'SELECT roundid FROM Rounds WHERE classid = :classid AND round = :round',
      { classid: after.classid, round: after.round },
    );
    if (newRoundid !== undefined
        && (await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid', { roundid: newRoundid }) ?? 0) > 0
        && await roundIsCompleted(db, newRoundid)) {
      return performPlaylistAfterRound(h, newRoundid);
    }
    await activatePlaylistEntry(h, after);
  }
  if (entry && entry.sceneid_at_finish > 0) {
    await settings.set('playlist_scene', entry.sceneid_at_finish);
    await settings.set('playlist_scene_at', Math.floor(Date.now() / 1000) + 10);
  } else if (entry && entry.continue_racing) {
    await h.setRacingState(1);
  }
}

export const SQL_UNSCHEDULED = (roundidExpr: string): string => 'FROM Roster'
  + '    INNER JOIN RegistrationInfo'
  + '    ON Roster.racerid = RegistrationInfo.racerid'
  + '   WHERE Roster.roundid = ' + roundidExpr
  + '      AND RegistrationInfo.passedinspection <> 0'
  + '      AND NOT EXISTS(SELECT 1 FROM RaceChart'
  + '        WHERE RaceChart.roundid = Roster.roundid'
  + '          AND RaceChart.racerid = Roster.racerid)';

interface RoundWithCountsRow extends Record<string, unknown> {
  roundid: number;
  groupid: number;
  round: number;
  classid: number;
  class: string;
  aggregate: number;
  roundname: string;
  roster_size: number;
  passed: number;
  unscheduled: number;
  departed: number;
  heats_scheduled: number;
  heats_run: number;
}

export async function jsonAllRounds(db: TypedDb, now: RunningRound): Promise<Record<string, unknown>[]> {
  let nextRoundid: number | undefined;
  if (now.roundid !== undefined && now.roundid !== null) {
    const entry = await playlistEntryFor(db, now.roundid as number | string);
    const q = entry ? await playlistEntryAfter(db, entry.seq) : await firstPlaylistEntry(db);
    if (q) {
      nextRoundid = await db.value<number>(
        'SELECT roundid FROM Rounds WHERE classid = :classid AND round = :roundno',
        { classid: q.classid, roundno: q.round },
      );
    }
  }
  const rows = await db.all<RoundWithCountsRow>(
    'SELECT roundid, roundid AS groupid, round, Classes.classid, class,'
    + " constituents > '' AS aggregate,"
    + (await useGroups(db) ? " class || ', ' ||" : '')
    + " 'Round ' || round AS roundname,"
    + ' (SELECT COUNT(*) FROM Roster WHERE Roster.roundid = Rounds.roundid) AS roster_size,'
    + ' (SELECT COUNT(*) FROM Roster INNER JOIN RegistrationInfo ON Roster.racerid = RegistrationInfo.racerid'
    + '   WHERE Roster.roundid = Rounds.roundid AND RegistrationInfo.passedinspection <> 0) AS passed,'
    + ' (SELECT COUNT(*) ' + SQL_UNSCHEDULED('Rounds.roundid') + ') AS unscheduled,'
    + ' (SELECT COUNT(DISTINCT racerid) ' + SQL_DEPARTED('Rounds.roundid') + ') AS departed,'
    + ' (SELECT COUNT(DISTINCT heat) FROM RaceChart WHERE roundid = Rounds.roundid) AS heats_scheduled,'
    + ' (SELECT COUNT(DISTINCT heat) FROM RaceChart WHERE roundid = Rounds.roundid'
    + '   AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)) AS heats_run'
    + ' FROM Rounds INNER JOIN Classes ON Rounds.classid = Classes.classid'
    + ' ORDER BY Classes.sortorder, class, round',
  );
  return Promise.all(rows.map(async (round) => {
    const roundid = round.roundid;
    const adjustments: Record<string, unknown>[] = [];
    if (round.unscheduled > 0 && round.heats_scheduled > 0) {
      adjustments.push(...await db.all<Record<string, unknown>>(
        "SELECT 'unscheduled' AS why, racerid, lastname, firstname, carnumber"
        + ' FROM RegistrationInfo WHERE racerid IN (SELECT Roster.racerid ' + SQL_UNSCHEDULED(':roundid') + ')',
        { roundid },
      ));
    }
    if (round.departed > 0) {
      adjustments.push(...await db.all<Record<string, unknown>>(
        "SELECT 'departed' AS why, racerid, lastname, firstname, carnumber"
        + ' FROM RegistrationInfo WHERE racerid IN (SELECT racerid ' + SQL_DEPARTED(':roundid') + ')',
        { roundid },
      ));
    }
    const r: Record<string, unknown> = {
      roundid,
      classid: round.classid,
      class: round.class,
      round: round.round,
      aggregate: Boolean(round.aggregate),
      roster_size: round.roster_size,
      passed: round.passed,
      unscheduled: round.unscheduled,
      adjustments,
      heats_scheduled: round.heats_scheduled,
      heats_run: round.heats_run,
      name: round.roundname,
    };
    if (roundid === nextRoundid) r['next-round'] = true;
    return r;
  }));
}
