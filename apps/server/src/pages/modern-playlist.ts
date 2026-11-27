// /playlist: the rounds playlist (which rounds to race in what order, and
// what happens after each). /api/playlist gives the page what it shows.

import type { AppContext } from '../app-context.ts';
import { tableExists } from '../db/typed-db.ts';
import type { TypedDb } from '../db/typed-db.ts';
import type { Settings } from '../db/settings.ts';
import { allScenes } from '../domain/kiosks.ts';
import { getRunningRound } from '../domain/racing.ts';
import { SQL_DEPARTED } from '../domain/schedule.ts';
import { classesAndRanks } from '../domain/standings.ts';
import type { Router } from '../http/router.ts';
import { Permission } from '../session/permissions.ts';
import { registerModernPage, registerPageApi } from './modern-page.ts';

/** Whether rounds are named with their group: there's more than one group. */
export async function namesGroups(db: TypedDb): Promise<boolean> {
  return (await db.value<number>('SELECT COUNT(*) FROM Classes') ?? 0) > 1;
}

/** Each round, with its roster, check-in and heat counts. */
export async function roundsWithCounts(db: TypedDb, groups: boolean) {
  return await db.all<{
    roundid: number; round: number; classid: number; class: string; aggregate: number; roundname: string;
    roster_size: number; passed: number; unscheduled: number; departed: number; heats_scheduled: number; heats_run: number;
  }>('SELECT roundid, round, Classes.classid, class,'
    + " constituents > '' AS aggregate,"
    + (groups ? " class || ', ' ||" : '') + " 'Round ' || round AS roundname,"
    + ' (SELECT COUNT(*) FROM Roster WHERE Roster.roundid = Rounds.roundid) AS roster_size,'
    + ' (SELECT COUNT(*) FROM Roster INNER JOIN RegistrationInfo ON Roster.racerid = RegistrationInfo.racerid'
    + '   WHERE Roster.roundid = Rounds.roundid AND RegistrationInfo.passedinspection <> 0) AS passed,'
    + ' (SELECT COUNT(*) FROM Roster INNER JOIN RegistrationInfo ON Roster.racerid = RegistrationInfo.racerid'
    + '   WHERE Roster.roundid = Rounds.roundid AND RegistrationInfo.passedinspection <> 0'
    + '   AND NOT EXISTS(SELECT 1 FROM RaceChart WHERE RaceChart.roundid = Roster.roundid AND RaceChart.racerid = Roster.racerid)) AS unscheduled,'
    + ` (SELECT COUNT(DISTINCT racerid) ${SQL_DEPARTED('Rounds.roundid')}) AS departed,`
    + ' (SELECT COUNT(DISTINCT heat) FROM RaceChart WHERE roundid = Rounds.roundid) AS heats_scheduled,'
    + ' (SELECT COUNT(DISTINCT heat) FROM RaceChart WHERE roundid = Rounds.roundid'
    + '   AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)) AS heats_run'
    + ' FROM Rounds INNER JOIN Classes ON Rounds.classid = Classes.classid'
    + ' ORDER BY Classes.sortorder, class, round');
}

async function hasPlaylistTables(db: TypedDb): Promise<boolean> {
  for (const t of ['Playlist', 'Scenes', 'SceneKiosk']) {
    if (!await tableExists(db, t)) return false;
  }
  return true;
}

export async function playlistData(db: TypedDb, settings: Settings) {
  if (!await hasPlaylistTables(db)) return { available: false };
  const groups = await namesGroups(db);
  const { classes, classseq } = await classesAndRanks(db);
  const labels = settings.labels();
  const running = await getRunningRound(db, settings) as { classid?: number | string; round?: number | string };
  return {
    available: true,
    useSubgroups: settings.boolean('use-subgroups'),
    groupLabel: labels.group.singular,
    subgroupLabel: labels.subgroup.singular,
    racingScene: Number(settings.string('racing_scene', '-1') || -1),
    scenes: (await allScenes(db)).map((s) => ({ sceneid: s.sceneid, name: s.name })),
    current: running.classid ? { classid: Number(running.classid), round: Number(running.round) } : null,
    classes: classseq.map((id) => {
      const c = classes.get(String(id))!;
      return { classid: id, name: c.class, aggregate: c.constituents.length > 0 };
    }),
    rounds: await roundsWithCounts(db, groups),
    queue: await db.all<{
      queueid: number; seq: number; classid: number; round: number; bucket_limit: number; bucketed: number;
      n_times_per_lane: number; sceneid_at_finish: number; continue_racing: number; roundname: string;
    }>('SELECT queueid, seq, Playlist.classid, Playlist.round, bucket_limit, bucketed, n_times_per_lane,'
      + ' sceneid_at_finish, continue_racing,'
      + (groups ? "class || ', ' || " : '') + "'Round ' || Playlist.round AS roundname"
      + ' FROM Playlist INNER JOIN Classes ON Playlist.classid = Classes.classid ORDER BY seq'),
  };
}

export function registerPlaylistPage(router: Router, app: AppContext): void {
  registerPageApi(router, app, '/api/playlist', Permission.SetUp, async ({ db, settings }) => await playlistData(db, settings));
  registerModernPage(router, app, {
    path: '/playlist',
    title: 'Racing Order',
    nav: 'playlist',
    phase: 'During Race',
    intro: 'Line up the rounds to race. When a round finishes, racing moves on to the next one in the list,'
      + ' making its roster and schedule as needed.',
    permission: Permission.SetUp,
    root: 'dn-playlist-root',
  });
}
