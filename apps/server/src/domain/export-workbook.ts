// Workbook export (Roster, Results, Standings sheets, Awards) for the Export page (/api/export).

import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { JsonFloat } from '../http/derbynet-json.ts';
import { addSpeedAwards, allAwards, type SpeedAward } from './awards.ts';
import { useGroups, useSubgroups } from './groups.ts';
import { FIRST_NAME_LAST_INITIAL, FULL_NAME, mangledName, ordinal } from './racing.ts';
import { showCarNameInStandings, standingsCatalog } from './standings-table.ts';
import { classesAndRanks, StandingsOracle, stkeyFullField, stkeyRound, stkeyRoundSubgroup } from './standings.ts';

type Cell = string | number | boolean | null | JsonFloat;
type Sheet = Cell[][];
export type Workbook = [string, Sheet][];

function formatNumber(format: string, v: number): JsonFloat {
  const m = /^%(\d+)?(?:\.(\d+))?f$/.exec(format);
  if (!m) return new JsonFloat(v);
  const decimals = m[2] !== undefined ? Number(m[2]) : 6;
  return new JsonFloat(Number(v.toFixed(decimals)));
}

async function roster(db: TypedDb, settings: Settings, showRacerid: boolean): Promise<Sheet> {
  const groups = await useGroups(db);
  const subgroups = useSubgroups(settings);
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const fullName = nameStyle === FULL_NAME;
  const l = settings.labels();
  const headings: Cell[] = [
    ...(showRacerid ? ['RacerID'] : []),
    ...(fullName ? ['First Name', 'Last Name'] : ['Name']),
    'From',
    'Car Number',
    'Car Name',
    ...(groups ? [l.group.singular] : []),
    ...(subgroups ? [l.subgroup.singular] : []),
    'Excluded?',
  ];
  const rows = await db.all<{
    racerid: number;
    firstname: string;
    lastname: string;
    note: string | null;
    carnumber: number;
    carname: string | null;
    passedinspection: number;
    exclude: number;
    classname: string;
    rankname: string;
  }>(
    'SELECT racerid, firstname, lastname, note, carnumber, carname, passedinspection, exclude,'
    + ' Classes.class AS classname, Ranks.rank AS rankname'
    + ' FROM RegistrationInfo INNER JOIN Classes ON RegistrationInfo.classid = Classes.classid'
    + ' INNER JOIN Ranks ON RegistrationInfo.rankid = Ranks.rankid'
    + ' WHERE passedinspection = 1 ORDER BY lastname, firstname',
  );
  return [
    headings,
    ...rows.map((row): Cell[] => [
      ...(showRacerid ? [row.racerid] : []),
      ...(fullName ? [row.firstname, row.lastname] : [mangledName(row, nameStyle)]),
      row.note,
      row.carnumber,
      row.carname,
      ...(groups ? [row.classname] : []),
      ...(subgroups ? [row.rankname] : []),
      row.exclude,
    ]),
  ];
}

async function results(db: TypedDb, settings: Settings): Promise<Sheet> {
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const headings: Cell[] = [
    'Class',
    'Round',
    'Heat',
    'Lane',
    ...(nameStyle === FULL_NAME ? ['FirstName', 'LastName'] : ['Name']),
    'CarNumber',
    'CarName',
    'FinishTime',
    'Scale MPH',
    'FinishPlace',
    'Completed',
  ];
  const trackLength = Number(settings.string('track-length', '40')) || 0;
  const fpsToScaleMph = 3600 * 25 / 5280;
  const rows = await db.all<{
    class: string;
    round: number;
    heat: number;
    lane: number;
    firstname: string;
    lastname: string;
    carnumber: number;
    carname: string | null;
    finishtime: number | null;
    finishplace: number | null;
    completed: string | null;
  }>(
    'SELECT class, round, heat, lane, firstname, lastname, carnumber, carname,'
    + ' finishtime, finishplace, completed'
    + ' FROM RaceChart INNER JOIN RegistrationInfo ON RaceChart.racerid = RegistrationInfo.racerid'
    + ' INNER JOIN Rounds ON RaceChart.roundid = Rounds.roundid'
    + ' INNER JOIN Classes ON Rounds.classid = Classes.classid'
    + ' ORDER BY completed, heat, lane',
  );
  return [
    headings,
    ...rows.map((row): Cell[] => {
      const time = row.finishtime;
      return [
        row.class,
        Math.trunc(row.round),
        Math.trunc(row.heat),
        Math.trunc(row.lane),
        ...(nameStyle === FIRST_NAME_LAST_INITIAL ? [mangledName(row, nameStyle)] : [row.firstname, row.lastname]),
        row.carnumber,
        row.carname,
        new JsonFloat(time ?? 0),
        time === null || time === 0 ? '--' : formatNumber('%4.1f', (trackLength / time) * fpsToScaleMph),
        row.finishplace,
        row.completed,
      ];
    }),
  ];
}

async function standings(
  db: TypedDb,
  settings: Settings,
  oracle: StandingsOracle,
  key: string,
  presentation: string,
): Promise<Sheet> {
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const showCarName = await showCarNameInStandings(db);
  const timeFormat = settings.string('finish-formatting', '%5.3f');
  const scoring = settings.integer('scoring', 0);
  const { useGroups: groups, useSubgroups: subgroups, usePoints: points } = oracle;
  const showSupergroup = presentation === 'subgroup';
  const l = settings.labels();

  const method = points ? 'Scoring by points'
    : scoring === 0 ? 'Averaging all heat times'
    : scoring === 1 ? "Dropping each racer's slowest time"
    : scoring === 2 ? "Using each racer's fastest time only"
    : 'Unknown scoring method';
  const headers: Cell[] = [
    'Place',
    'Car Number',
    'Name',
    ...(showCarName ? ['Car Name'] : []),
    ...(groups ? [l.group.singular, `In ${l.group.singular}`] : []),
    ...(subgroups ? [l.subgroup.singular, `In ${l.subgroup.singular}`] : []),
    ...(showSupergroup ? [`In ${l.supergroup.singular}`] : []),
    'Heats',
    points ? `Total Points (1st = ${settings.laneCount()})` : 'Average',
    'Best',
    'Worst',
  ];

  const sheet: Sheet = [[method], headers];
  for (const row of oracle.resultSummary) {
    const p = row.outcome ?? new Map<string, number | string>();
    if (!p.has(key)) continue;
    const roundid = row.roundid;
    const inGroup = presentation === 'ff' || presentation === 'class' || presentation === 'subgroup';
    sheet.push([
      p.get(key)!,
      row.carnumber,
      mangledName(row, nameStyle),
      ...(showCarName ? [row.carname] : []),
      ...(groups ? [row.class, inGroup ? p.get(stkeyRound(roundid)) ?? null : ''] : []),
      ...(subgroups ? [row.rank, p.get(stkeyRoundSubgroup(roundid, row.rankid)) ?? null] : []),
      ...(showSupergroup ? [p.get(stkeyFullField()) ?? ''] : []),
      row.base,
      ...(points
        ? [row.avg ?? 0, ordinal(row.best ?? 0), ordinal(row.worst ?? 0)]
        : [formatNumber(timeFormat, row.avg ?? 0), formatNumber(timeFormat, row.best ?? 0), formatNumber(timeFormat, row.worst ?? 0)]),
    ]);
  }
  return sheet;
}

async function awards(db: TypedDb, settings: Settings): Promise<Sheet> {
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const fullName = nameStyle === FULL_NAME;
  const groups = await useGroups(db);
  const subgroups = useSubgroups(settings);
  const l = settings.labels();
  const headings: Cell[] = [
    'Award Name',
    'Award Type',
    ...(groups ? [l.group.singular] : []),
    ...(subgroups ? [l.subgroup.singular] : []),
    ...(fullName ? ['First Name', 'Last Name'] : ['Name']),
    'Car Number',
    'Car Name',
  ];
  const { classes, ranks } = await classesAndRanks(db);
  const speedAwards: SpeedAward[] = [];
  const reservedOverall = await addSpeedAwards(db, speedAwards);
  const all = [...speedAwards, ...await allAwards(db, true, reservedOverall)];
  return [
    headings,
    ...all.map((a): Cell[] => [
      a.awardname,
      a.awardtype,
      ...(groups ? [a.classid === 0 || a.classid === null ? null : classes.get(String(a.classid))?.class ?? null] : []),
      ...(subgroups ? [a.rankid === 0 || a.rankid === null ? null : ranks.get(String(a.rankid))?.rank ?? null] : []),
      ...(fullName ? [a.firstname, a.lastname] : [mangledName(a, nameStyle)]),
      a.carnumber,
      a.carname,
    ]),
  ];
}

export async function exportAll(db: TypedDb, options: { showRacerid: boolean }): Promise<Workbook> {
  const settings = await Settings.load(db);
  const workbook: Workbook = [
    ['Roster', await roster(db, settings, options.showRacerid)],
    ['Results', await results(db, settings)],
  ];
  const oracle = await StandingsOracle.load(db, settings);
  for (const entry of standingsCatalog(oracle, settings)) {
    let title = 'Standings ' + entry.name.replaceAll('/', '-');
    if (Buffer.byteLength(title) > 31) title = 'Standings ' + entry.key;
    if (entry.presentation === 'ff') title = 'Standings';
    workbook.push([title, [[`Standings for ${entry.name}`], ...await standings(db, settings, oracle, entry.key, entry.presentation)]]);
  }
  workbook.push(['Awards', await awards(db, settings)]);
  return workbook;
}
