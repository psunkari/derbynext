// database.check: checks the rules the race file should keep, and refuses
// with each broken one and the rows that break it.

import { query, refuse } from '../calls/define.ts';
import { currentSchema } from '../db/schema.ts';
import { Permission } from '../session/permissions.ts';

/** Each check's name, and a query for the rows that break it. */
const CHECKS: [string, string][] = [
  ['awardid-awardtypeid',
    'SELECT * FROM Awards WHERE awardtypeid NOT IN (SELECT awardtypeid FROM AwardTypes)'],
  ['award-racerid',
    'SELECT * FROM Awards WHERE racerid IS NOT NULL AND racerid <> 0 AND racerid NOT IN (SELECT racerid FROM RegistrationInfo)'],
  ['classes-round1',
    'SELECT * FROM Classes WHERE constituents = \'\' AND rankids = \'\'  AND classid NOT IN (SELECT DISTINCT classid FROM Rounds WHERE round = 1)'],
  ['aggregate-members',
    'SELECT * FROM Classes WHERE (constituents <> \'\' OR rankids <> \'\')  AND classid IN (SELECT DISTINCT classid FROM RegistrationInfo)'],
  ['aggregate-ranks',
    'SELECT * FROM Classes WHERE (constituents <> \'\' OR rankids <> \'\')  AND classid IN (SELECT DISTINCT classid FROM Ranks)'],
  ['classes-constituent',
    'SELECT * FROM Classes WHERE constituents <> \'\' AND classid NOT IN (SELECT DISTINCT dependent FROM ConstituentClasses)'],
  ['classes-sortorder',
    'SELECT * FROM Classes WHERE sortorder IS NULL'],
  ['classes-ambiguous-sort',
    'SELECT sortorder, COUNT(*) FROM Classes GROUP BY sortorder HAVING COUNT(*) > 1'],
  ['constituentclasses-antecedent',
    'SELECT * FROM ConstituentClasses WHERE antecedent NOT IN (SELECT DISTINCT classid FROM Classes)'],
  ['constituentclasses-dependent',
    'SELECT * FROM ConstituentClasses WHERE dependent NOT IN (SELECT DISTINCT classid FROM Classes WHERE constituents <> \'\')'],
  ['racechart-classid',
    'SELECT * FROM RaceChart WHERE classid <> (SELECT classid FROM Rounds WHERE Rounds.roundid = RaceChart.roundid)'],
  ['racechart-roundid',
    'SELECT * FROM RaceChart WHERE roundid NOT IN (SELECT roundid FROM Rounds)'],
  ['racechart-masterheat',
    'SELECT * FROM RaceChart AS rc1 WHERE masterheat <> 0 AND EXISTS(SELECT 1 FROM RaceChart AS rc2            WHERE rc1.roundid = rc2.roundid AND rc1.heat = rc2.heat              AND rc1.masterheat <> rc2.masterheat)'],
  ['racechart-masterheat2',
    'SELECT * FROM RaceChart AS rc1 WHERE masterheat <> 0 AND (rc1.completed IS NULL OR rc1.completed = \'\') AND EXISTS(SELECT 1 FROM RaceChart AS rc2            WHERE rc1.masterheat = rc2.masterheat             AND (rc2.completed IS NULL OR rc2.completed = \'\')             AND (rc1.roundid <> rc2.roundid OR rc1.heat <> rc2.heat)) ORDER BY masterheat, roundid, heat'],
  ['racechart-straight-lanes',
    'SELECT roundid, heat, COUNT(*) FROM RaceChart GROUP BY roundid, heat HAVING COUNT(*) > (SELECT CAST(COALESCE(itemvalue, \'6\') AS INTEGER) FROM RaceInfo                    WHERE itemkey = \'lane_count\')'],
  ['racechart-one-car-per-lane',
    'SELECT roundid, heat, lane, COUNT(*) FROM RaceChart GROUP BY roundid, heat, lane HAVING COUNT(*) > 1'],
  ['racechart-lane',
    'SELECT * FROM RaceChart WHERE lane IS NULL OR CAST(lane AS TEXT) = \'\''],
  ['ranks-classid',
    'SELECT * FROM Ranks WHERE classid NOT IN (SELECT classid FROM Classes)'],
  ['ranks-sortorder',
    'SELECT * FROM Ranks WHERE sortorder IS NULL'],
  ['ranks-ambiguous-sort',
    'SELECT classid, sortorder, COUNT(*) FROM Ranks GROUP BY classid, sortorder HAVING COUNT(*) > 1'],
  ['racer-partitionid',
    'SELECT * FROM RegistrationInfo WHERE partitionid NOT IN (SELECT partitionid FROM Partitions)'],
  ['racer-classid',
    'SELECT * FROM RegistrationInfo WHERE classid NOT IN (SELECT classid FROM Classes)'],
  ['racer-rankid',
    'SELECT * FROM RegistrationInfo WHERE rankid NOT IN (SELECT rankid FROM Ranks)'],
  ['roster-roundid',
    'SELECT * FROM Roster WHERE roundid NOT IN (SELECT roundid FROM Rounds)'],
  ['roster-classid',
    'SELECT * FROM Roster WHERE classid <> (SELECT classid FROM Rounds WHERE Rounds.roundid = Roster.roundid)'],
  ['roster-racerid',
    'SELECT * FROM Roster WHERE racerid NOT IN (SELECT racerid FROM RegistrationInfo)'],
  ['roster-duplicates',
    'SELECT racerid, classid, COUNT(*) FROM Roster WHERE roundid IN (SELECT roundid FROM Rounds WHERE round = 1) GROUP BY racerid, classid HAVING COUNT(*) > 1'],
  ['roster-round-classid',
    'SELECT * FROM RegistrationInfo JOIN Rounds USING (classid) JOIN Roster USING (racerid) WHERE round = 1  AND RegistrationInfo.classid <> Roster.classid'],
  ['rounds-sequential',
    'SELECT * FROM Rounds AS rnext WHERE round <> 1  AND NOT EXISTS(SELECT 1 FROM Rounds AS rprev                 WHERE rnext.classid = rprev.classid                  AND rnext.round = rprev.round + 1)'],
  ['rounds-classid',
    'SELECT * FROM Rounds WHERE classid NOT IN (SELECT classid FROM Classes)'],
  ['scenekiosk-scene',
    'SELECT * FROM SceneKiosk WHERE sceneid NOT IN (SELECT sceneid FROM Scenes)'],
  ['playlist-seq',
    'SELECT * FROM Playlist WHERE seq IS NULL'],
  ['playlist-ambiguous-seq',
    'SELECT seq, COUNT(*) FROM Playlist GROUP BY seq HAVING COUNT(*) > 1'],
  ['playlist-classid',
    'SELECT * FROM Playlist WHERE classid NOT IN (SELECT classid FROM Classes)'],
  ['playlist-round',
    'SELECT * FROM Playlist WHERE round is NULL'],
  ['partition-rankid',
    'SELECT * FROM Partitions WHERE rankid NOT IN (SELECT rankid FROM Ranks)'],
  ['partition-sortorder',
    'SELECT * FROM Partitions WHERE sortorder IS NULL'],
];

export const databaseCheck = query({
  name: 'database.check',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db }) {
    const broken: Record<string, unknown[]> = {};
    for (const [tag, sql] of CHECKS) {
      const rows = await db.all(sql);
      if (rows.length > 0) broken[tag] = rows;
    }
    if (Object.keys(broken).length) refuse('corrupt', 'Discrepancies detected', broken);
    return {};
  },
});

export const databaseCheckCalls = [databaseCheck] as const;
