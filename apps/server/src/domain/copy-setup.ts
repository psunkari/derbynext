// Copy race setup (groups, subgroups, aggregates, awards, ballot depths, scenes,
// and track/scoring/plan settings — without racers, photos, or heat results)
// from another race database or from a .sqlite / .zip archive.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { refuse } from '../calls/define.ts';
import { Settings } from '../db/settings.ts';
import { SqliteDb, type TypedDb } from '../db/typed-db.ts';
import { readZip, type ZipEntry } from '../media/zip.ts';
import { recordAction } from './racers.ts';

const AD_HOC_AWARDTYPE = 6;

/** Setup-level RaceInfo keys carried over to a new race (excluding event title, folders, tokens, and live state). */
export const COPIED_SETUP_KEYS = new Set([
  'derbynext-plan-done',
  'derbynext-club',
  'derbynext-runs-per-lane',
  'derbynext-public-phones',
  'lane_count',
  'track-length',
  'unused-lane-mask',
  'reverse-lanes',
  'lane-colors',
  'finish-formatting',
  'now-racing-linger-ms',
  'warn-no-timer',
  'name-style',
  'car-numbering',
  'supergroup-label',
  'partition-label',
  'n-pack-trophies',
  'n-den-trophies',
  'n-rank-trophies',
  'one-trophy-per',
  'use-xbs',
  'xbs-award',
  'use-points',
  'scoring',
  'max-runs-per-car',
  'rotation-schedule',
  'use-master-sched',
  'use-subgroups',
  'group-formation-rule',
  'full-field-calc',
  'images-dir',
  'photos-on-now-racing',
  'upload-videos',
  'racing_scene',
  'replay-skipback',
  'replay-num-showings',
  'replay-rate',
]);

export interface CopySetupSummary {
  groups: number;
  awards: number;
  scenes: number;
}

function remapIdList(csv: string | null | undefined, map: Map<number, number>): string {
  if (!csv) return '';
  return csv
    .split(',')
    .map((s) => map.get(Number(s.trim())))
    .filter((id): id is number => id !== undefined)
    .join(',');
}

/**
 * Copies groups, subgroups, partitions, aggregates, non-ad-hoc awards (with
 * winners cleared and ballot depths kept), scenes, and setup RaceInfo keys
 * from `sourceDb` into an empty `targetDb` (0 racers).
 */
export async function copyRaceSetup(targetDb: TypedDb, sourceDb: TypedDb): Promise<CopySetupSummary> {
  const existingRacers = Number(await targetDb.value<number>('SELECT COUNT(*) FROM RegistrationInfo') ?? 0);
  if (existingRacers > 0) {
    refuse(
      'has-racers',
      'This race already has racers. Delete racers first on Race Files / Backups before copying setup from another race.',
    );
  }
  const existingResults = Number(
    await targetDb.value<number>('SELECT COUNT(*) FROM RaceChart WHERE finishtime IS NOT NULL OR finishplace IS NOT NULL') ?? 0,
  );
  if (existingResults > 0) {
    refuse('has-results', 'This race already has heat results.');
  }

  // Read setup snapshot from sourceDb before entering targetDb's transaction
  const srcClasses = await sourceDb.all<{
    classid: number;
    class: string;
    constituents: string | null;
    rankids: string | null;
    durable: number | null;
    ntrophies: number | null;
    sortorder: number | null;
  }>('SELECT classid, class, constituents, rankids, durable, ntrophies, sortorder FROM Classes ORDER BY sortorder, classid');

  const srcRanks = await sourceDb.all<{
    rankid: number;
    rank: string;
    classid: number;
    ntrophies: number | null;
    sortorder: number | null;
  }>('SELECT rankid, rank, classid, ntrophies, sortorder FROM Ranks ORDER BY sortorder, rankid');

  const hasPartitions = await sourceDb.tableExists('Partitions');
  const srcPartitions = hasPartitions
    ? await sourceDb.all<{ partitionid: number; name: string; rankid: number; sortorder: number | null }>(
        'SELECT partitionid, name, rankid, sortorder FROM Partitions ORDER BY sortorder, partitionid',
      )
    : [];

  const srcAwards = await sourceDb.all<{
    awardid: number;
    awardname: string;
    awardtypeid: number;
    classid: number | null;
    rankid: number | null;
    sort: number | null;
  }>('SELECT awardid, awardname, awardtypeid, classid, rankid, sort FROM Awards WHERE awardtypeid <> :adhoc ORDER BY sort, awardid', {
    adhoc: AD_HOC_AWARDTYPE,
  });

  const srcBallotAwards = await sourceDb.tableExists('BallotAwards')
    ? await sourceDb.all<{ ballotid: number; awardid: number; depth: number }>('SELECT ballotid, awardid, depth FROM BallotAwards')
    : [];

  const hasScenes = await sourceDb.tableExists('Scenes') && await sourceDb.tableExists('SceneKiosk');
  const srcScenes = hasScenes
    ? await sourceDb.all<{ sceneid: number; name: string; sortorder: number | null }>('SELECT sceneid, name, sortorder FROM Scenes ORDER BY sortorder, sceneid')
    : [];
  const srcSceneKiosks = hasScenes
    ? await sourceDb.all<{ sceneid: number; kiosk_name: string; page: string }>('SELECT sceneid, kiosk_name, page FROM SceneKiosk ORDER BY scenekioskid')
    : [];

  const srcSettings = await sourceDb.all<{ itemkey: string; itemvalue: string | null }>(
    'SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid',
  );

  return await targetDb.transaction(async () => {
    // Clear empty schedules/rounds/groups/awards in targetDb
    if (await targetDb.tableExists('Playlist')) await targetDb.run('DELETE FROM Playlist');
    await targetDb.run('DELETE FROM RaceChart');
    await targetDb.run('DELETE FROM Roster');
    await targetDb.run('DELETE FROM Rounds');
    if (await targetDb.tableExists('BallotAwards')) await targetDb.run('DELETE FROM BallotAwards');
    if (await targetDb.tableExists('BallotValues')) await targetDb.run('DELETE FROM BallotValues');
    await targetDb.run('DELETE FROM Awards');
    if (await targetDb.tableExists('ConstituentClasses')) await targetDb.run('DELETE FROM ConstituentClasses');
    if (await targetDb.tableExists('Partitions')) await targetDb.run('DELETE FROM Partitions');
    await targetDb.run('DELETE FROM Ranks');
    await targetDb.run('DELETE FROM Classes');

    const classMap = new Map<number, number>();
    const rankMap = new Map<number, number>();
    const awardMap = new Map<number, number>();
    const sceneMap = new Map<number, number>();

    // 1. Insert Classes (first with empty constituents/rankids, then patch remapped aggregate references)
    for (const c of srcClasses) {
      await targetDb.run(
        'INSERT INTO Classes (class, constituents, rankids, durable, ntrophies, sortorder)'
        + " VALUES (:cls, '', '', :durable, :ntrophies, :sortorder)",
        {
          cls: c.class,
          durable: c.durable ?? null,
          ntrophies: c.ntrophies ?? -1,
          sortorder: c.sortorder ?? null,
        },
      );
      const newId = Number(await targetDb.value<number>('SELECT classid FROM Classes WHERE class = :cls', { cls: c.class }));
      classMap.set(Number(c.classid), newId);
    }

    // 2. Insert Ranks
    for (const r of srcRanks) {
      const newClassId = classMap.get(Number(r.classid));
      if (!newClassId) continue;
      await targetDb.run(
        'INSERT INTO Ranks (rank, classid, ntrophies, sortorder) VALUES (:rank, :classid, :ntrophies, :sortorder)',
        {
          rank: r.rank,
          classid: newClassId,
          ntrophies: r.ntrophies ?? -1,
          sortorder: r.sortorder ?? null,
        },
      );
      const newRankId = Number(
        await targetDb.value<number>('SELECT MAX(rankid) FROM Ranks WHERE classid = :classid AND rank = :rank', {
          classid: newClassId,
          rank: r.rank,
        }),
      );
      rankMap.set(Number(r.rankid), newRankId);
    }

    // 3. Patch aggregate Classes (constituents, rankids, ConstituentClasses) & create Round 1 for non-aggregates
    const hasConstituents = await targetDb.tableExists('ConstituentClasses');
    for (const c of srcClasses) {
      const newClassId = classMap.get(Number(c.classid))!;
      const mappedConstituents = remapIdList(c.constituents, classMap);
      const mappedRanks = remapIdList(c.rankids, rankMap);
      if (mappedConstituents || mappedRanks) {
        await targetDb.run(
          'UPDATE Classes SET constituents = :con, rankids = :rks WHERE classid = :id',
          { con: mappedConstituents, rks: mappedRanks, id: newClassId },
        );
        if (hasConstituents && mappedConstituents) {
          for (const ant of mappedConstituents.split(',').map(Number)) {
            await targetDb.run('INSERT INTO ConstituentClasses (antecedent, dependent) VALUES (:ant, :dep)', {
              ant,
              dep: newClassId,
            });
          }
        }
      } else {
        await targetDb.run('INSERT INTO Rounds (round, classid, charttype, phase) VALUES (1, :classid, 0, 0)', {
          classid: newClassId,
        });
      }
    }

    // 4. Insert Partitions
    if (await targetDb.tableExists('Partitions')) {
      for (const p of srcPartitions) {
        const newRankId = rankMap.get(Number(p.rankid));
        if (!newRankId) continue;
        await targetDb.run(
          'INSERT INTO Partitions (name, rankid, sortorder) VALUES (:name, :rankid, :sortorder)',
          { name: p.name, rankid: newRankId, sortorder: p.sortorder ?? null },
        );
      }
    }

    // 5. Insert non-ad-hoc Awards (winners cleared to 0) and BallotAwards
    for (const a of srcAwards) {
      const newClassId = a.classid ? (classMap.get(Number(a.classid)) ?? 0) : 0;
      const newRankId = a.rankid ? (rankMap.get(Number(a.rankid)) ?? 0) : 0;
      await targetDb.run(
        'INSERT INTO Awards (awardname, awardtypeid, classid, rankid, racerid, sort)'
        + ' VALUES (:name, :typeid, :classid, :rankid, 0, :sort)',
        {
          name: a.awardname,
          typeid: a.awardtypeid,
          classid: newClassId,
          rankid: newRankId,
          sort: a.sort ?? 0,
        },
      );
      const newAwardId = Number(await targetDb.value<number>('SELECT MAX(awardid) FROM Awards WHERE awardname = :name', { name: a.awardname }));
      awardMap.set(Number(a.awardid), newAwardId);
    }
    if (await targetDb.tableExists('BallotAwards')) {
      for (const ba of srcBallotAwards) {
        const newAwardId = awardMap.get(Number(ba.awardid));
        if (!newAwardId || Number(ba.depth) <= 0) continue;
        await targetDb.run(
          'INSERT INTO BallotAwards (ballotid, awardid, depth) VALUES (:ballotid, :awardid, :depth)',
          { ballotid: Number(ba.ballotid) || 1, awardid: newAwardId, depth: Number(ba.depth) },
        );
      }
    }

    // 6. Copy Scenes & SceneKiosk if source has scenes
    if (srcScenes.length > 0 && await targetDb.tableExists('Scenes') && await targetDb.tableExists('SceneKiosk')) {
      await targetDb.run('DELETE FROM SceneKiosk');
      await targetDb.run('DELETE FROM Scenes');
      for (const s of srcScenes) {
        await targetDb.run('INSERT INTO Scenes (name, sortorder) VALUES (:name, :sortorder)', {
          name: s.name,
          sortorder: s.sortorder ?? null,
        });
        const newSceneId = Number(await targetDb.value<number>('SELECT MAX(sceneid) FROM Scenes WHERE name = :name', { name: s.name }));
        sceneMap.set(Number(s.sceneid), newSceneId);
      }
      for (const sk of srcSceneKiosks) {
        const newSceneId = sceneMap.get(Number(sk.sceneid));
        if (!newSceneId) continue;
        await targetDb.run('INSERT INTO SceneKiosk (sceneid, kiosk_name, page) VALUES (:sceneid, :kiosk, :page)', {
          sceneid: newSceneId,
          kiosk: sk.kiosk_name,
          page: sk.page,
        });
      }
    }

    // 7. Apply setup RaceInfo keys (remapping full-field-calc and racing_scene IDs)
    for (const k of COPIED_SETUP_KEYS) {
      await targetDb.run('DELETE FROM RaceInfo WHERE itemkey = :k', { k });
    }
    const targetSettings = await Settings.load(targetDb);
    const latestValues = new Map<string, string>();
    for (const row of srcSettings) {
      if (COPIED_SETUP_KEYS.has(row.itemkey)) {
        latestValues.set(row.itemkey, row.itemvalue ?? '');
      }
    }
    for (const [key, rawVal] of latestValues) {
      let val = rawVal;
      if (key === 'full-field-calc' && Number(val) > 0) {
        val = String(classMap.get(Number(val)) ?? 0);
      } else if (key === 'racing_scene' && Number(val) > 0) {
        val = String(sceneMap.get(Number(val)) ?? -1);
      }
      await targetSettings.set(key, val);
    }

    await recordAction(targetDb, { action: 'setup.*copy', groups: srcClasses.length, awards: srcAwards.length });
    return { groups: srcClasses.length, awards: srcAwards.length, scenes: srcScenes.length };
  });
}

/**
 * Copies setup from an uploaded `.sqlite`, `.db`, or `.zip` race archive into `targetDb`.
 */
export async function copyRaceSetupFromArchive(
  targetDb: TypedDb,
  data: Buffer,
  filename: string,
): Promise<CopySetupSummary> {
  const isZip = (data.length >= 4 && data.subarray(0, 4).toString('binary') === 'PK\x03\x04') || filename.toLowerCase().endsWith('.zip');
  let sqliteBytes: Buffer;
  if (isZip) {
    let entries: ZipEntry[];
    try {
      entries = readZip(data);
    } catch (err) {
      refuse('bad-archive', err instanceof Error ? err.message : 'Could not read that ZIP file.');
    }
    const dbEntry = entries.find((e) => /\.(sqlite|db)$/i.test(e.name));
    if (!dbEntry) refuse('no-database', 'That ZIP file does not contain a race database (.sqlite).');
    sqliteBytes = dbEntry.data;
  } else {
    if (data.length < 16 || data.subarray(0, 15).toString('ascii') !== 'SQLite format 3') {
      refuse('bad-database', 'Upload a DerbyNext or DerbyNet race file (.sqlite or .zip).');
    }
    sqliteBytes = data;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'derbynext-copysetup-'));
  const sqliteFile = join(tmp, 'source.sqlite');
  try {
    writeFileSync(sqliteFile, sqliteBytes);
    const srcRaw = new DatabaseSync(sqliteFile, { readOnly: true });
    try {
      const srcDb = new SqliteDb(srcRaw);
      if (!await srcDb.tableExists('RaceInfo') || !await srcDb.tableExists('Classes')) {
        refuse('bad-database', 'That SQLite file is not a valid race database.');
      }
      return await copyRaceSetup(targetDb, srcDb);
    } finally {
      srcRaw.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
