// Typed domain logic and repository for racers, check-in, barcodes,
// car numbering, and racer creation.

import { refuse } from '../calls/define.ts';
import { currentRace } from '../http/race-context.ts';
import { Settings } from '../db/settings.ts';
import { TypedDb } from '../db/typed-db.ts';
import { type SqlValue, sqlDateTime } from '../db/typed-db.ts';
import type { Photos } from './photos.ts';
import { createClass, groupFormationRule } from './groups.ts';
import { classesAndRanks } from './standings.ts';

const CLASS_COLUMN_WIDTH = 75;
const RANK_COLUMN_WIDTH = 75;
export const DEFAULT_PARTITION_NAME = 'Default';

export function trimWhitespace(v: string | number | boolean | null | undefined): string {
  const s = v === undefined || v === null || v === false ? '' : v === true ? '1' : String(v);
  return s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
}

export function substrBytes(s: string, n: number): string {
  const b = Buffer.from(s, 'utf8');
  return b.length <= n ? s : b.subarray(0, n).toString('utf8');
}

export function parseBoolFlag(v: unknown): boolean {
  if (v === undefined || v === null || v === false) return false;
  if (typeof v === 'string') return v !== '' && v !== '0';
  if (typeof v === 'number') return v !== 0;
  return true;
}

export function toIntOrZero(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const m = /^\s*([+-]?\d+)/.exec(v);
    return m ? Number.parseInt(m[1]!, 10) : 0;
  }
  return 0;
}

export const CHECKIN_TABLE_SELECT_FROM =
  'SELECT racerid, carnumber, lastname, firstname, carname, imagefile, carphoto,'
  + ' Partitions.partitionid AS partitionid, Partitions.sortorder AS partition_sortorder, Partitions.name AS partition_name, note,'
  + ' RegistrationInfo.classid, class, RegistrationInfo.rankid, rank, passedinspection, exclude,'
  + ' EXISTS(SELECT 1 FROM RaceChart WHERE RaceChart.racerid = RegistrationInfo.racerid) AS scheduled,'
  + ' EXISTS(SELECT 1 FROM RaceChart WHERE RaceChart.classid = RegistrationInfo.classid) AS denscheduled,'
  + ' EXISTS(SELECT 1 FROM Awards WHERE Awards.awardname = :xbs_award_name AND'
  + '                                   Awards.racerid = RegistrationInfo.racerid) AS xbs'
  + ' FROM RegistrationInfo INNER JOIN Classes ON RegistrationInfo.classid = Classes.classid'
  + ' INNER JOIN Ranks ON RegistrationInfo.rankid = Ranks.rankid'
  + ' INNER JOIN Partitions ON RegistrationInfo.partitionid = Partitions.partitionid';

export async function xbsAwardName(db: TypedDb): Promise<string> {
  const val = await db.value<string>('SELECT itemvalue FROM RaceInfo WHERE itemkey = :key ORDER BY raceinfoid', { key: 'xbs-award' });
  return val ?? 'Exclusively By Scout';
}

export async function parseCarNumbering(db: TypedDb): Promise<{ mult: number; smallest: number }> {
  const raw = await db.value<string>('SELECT itemvalue FROM RaceInfo WHERE itemkey = :key ORDER BY raceinfoid', { key: 'car-numbering' }) ?? '100+101';
  const [multS, smallestS] = String(raw).split('+');
  return {
    mult: toIntOrZero(multS ?? ''),
    smallest: toIntOrZero(smallestS ?? ''),
  };
}

export interface NextCarNumberRow extends Record<string, unknown> {
  partitionid: number;
  next_carnumber: number;
}

export async function nextCarNumbers(db: TypedDb): Promise<NextCarNumberRow[]> {
  const { mult, smallest } = await parseCarNumbering(db);
  const sql = mult === 0
    ? 'SELECT partitionid,'
      + '      COALESCE(1 + (SELECT MIN(carnumber) FROM RegistrationInfo AS reg'
      + '                    WHERE carnumber >= smallest'
      + '                      AND NOT EXISTS(SELECT 1 FROM RegistrationInfo AS conflict'
      + '                                     WHERE conflict.carnumber = 1 + reg.carnumber)),'
      + '               smallest)'
      + '     AS next_carnumber'
      + ' FROM Partitions, (SELECT CAST(:smallest AS INTEGER) AS smallest, CAST(:mult AS INTEGER) AS mult) AS k'
      + ' ORDER BY sortorder'
    : 'SELECT partitionid,'
      + '      COALESCE(1 + (SELECT MIN(carnumber) FROM RegistrationInfo AS reg'
      + '                    WHERE carnumber >= (smallest + (sortorder - 1) * mult) - 1'
      + '                      AND carnumber < (smallest + sortorder * mult)'
      + '                      AND NOT EXISTS(SELECT 1 FROM RegistrationInfo AS conflict'
      + '                                     WHERE conflict.carnumber = 1 + reg.carnumber)),'
      + '               smallest + (sortorder - 1) * mult)'
      + '     AS next_carnumber'
      + ' FROM Partitions, (SELECT CAST(:smallest AS INTEGER) AS smallest, CAST(:mult AS INTEGER) AS mult) AS k'
      + ' ORDER BY sortorder';
  return await db.all<NextCarNumberRow>(sql, { smallest, mult });
}

export async function nextCarNumberForPartition(db: TypedDb, partitionid: number): Promise<number | null> {
  const { mult, smallest } = await parseCarNumbering(db);
  const row = await db.one<{ next_carnumber: number | null }>(
    'SELECT (CASE WHEN NOT EXISTS(SELECT 1 FROM RegistrationInfo AS conflict WHERE conflict.carnumber = lbound)'
    + '  THEN lbound ELSE 1 + MIN(carnumber) END) AS next_carnumber'
    + ' FROM (SELECT partitionid, CAST(:mult0 AS INTEGER) AS mult,'
    + '              :smallest  + (sortorder - 1) * :mult  AS lbound,'
    + '              :smallest2 + (sortorder    ) * :mult2 AS ubound'
    + '         FROM Partitions WHERE partitionid = :partitionid) AS part'
    + ' LEFT JOIN (SELECT carnumber FROM RegistrationInfo) AS reg'
    + '  ON  carnumber >= lbound AND (mult = 0 OR carnumber <  ubound)'
    + '  AND NOT EXISTS(SELECT 1 FROM RegistrationInfo conflict WHERE conflict.carnumber = 1 + reg.carnumber)'
    + ' GROUP BY lbound',
    { partitionid, mult0: mult, mult, smallest, mult2: mult, smallest2: smallest },
  );
  return row?.next_carnumber ?? null;
}

export async function recordAction(db: TypedDb, args: Record<string, unknown>): Promise<void> {
  try {
    await db.run('INSERT INTO ActionHistory(received, request) VALUES(:now, :args)', {
      now: sqlDateTime(), args: JSON.stringify(args),
    });
  } catch {
    // Ignore logging errors
  }
}

export async function fillInMissingRosterEntries(db: TypedDb): Promise<void> {
  await db.exec(
    'INSERT INTO Roster(roundid, classid, racerid) SELECT roundid, RegistrationInfo.classid, racerid'
    + ' FROM Rounds INNER JOIN RegistrationInfo ON Rounds.classid = RegistrationInfo.classid WHERE round = 1'
    + ' AND NOT EXISTS(SELECT 1 FROM Roster WHERE Roster.roundid = Rounds.roundid AND Roster.racerid = RegistrationInfo.racerid)'
    + ' ORDER BY Rounds.roundid, RegistrationInfo.racerid',
  );
}

export async function findOrCreateClass(db: TypedDb, classname: string, withFirstRound = true): Promise<number> {
  const name = substrBytes(trimWhitespace(classname), CLASS_COLUMN_WIDTH);
  const existing = await db.value<number>('SELECT classid FROM Classes WHERE class = :classname', { classname: name });
  if (existing !== undefined) return existing;
  return await createClass(db, name, withFirstRound);
}

export async function createPartitionInExistingRank(db: TypedDb, name: string, rankid: number): Promise<void> {
  await db.run(
    'INSERT INTO Partitions(name, rankid, sortorder) VALUES(:name, :rankid,'
    + ' (SELECT 1 + COALESCE(MAX(sortorder), COUNT(*)) FROM Partitions))',
    { name, rankid },
  );
  const partitionid = await db.value<number>('SELECT partitionid FROM Partitions WHERE name = :name', { name });
  await recordAction(db, { action: 'partition.*create', partitionid, name, rankid });
}

export async function findOrCreateRank(db: TypedDb, rankname: string, classid: number, withPartition = true): Promise<number> {
  const name = substrBytes(trimWhitespace(rankname), RANK_COLUMN_WIDTH);
  let rankid = await db.value<number>('SELECT rankid FROM Ranks WHERE rank = :rankname AND classid = :classid', {
    rankname: name,
    classid,
  });
  if (rankid !== undefined) return rankid;

  await db.run('INSERT INTO Ranks(rank, classid) VALUES(:rankname, :classid)', { rankname: name, classid });
  rankid = (await db.value<number>('SELECT rankid FROM Ranks WHERE rank = :rankname AND classid = :classid', {
    rankname: name,
    classid,
  }))!;

  if (withPartition) {
    const partid = await findOrCreatePartition(db, name);
    const partRankId = await db.value<number>('SELECT rankid FROM Partitions WHERE partitionid = :partitionid', {
      partitionid: partid,
    });
    if (partRankId !== rankid) {
      const cl = await db.value<string>('SELECT class FROM Classes WHERE classid = (SELECT classid FROM Ranks WHERE rankid = :rankid)', {
        rankid,
      }) ?? '';
      let n = 0;
      let suffix = '';
      while ((await db.value<number>('SELECT COUNT(*) FROM Partitions WHERE name = :pname', { pname: `${cl}-${name}${suffix}` }) ?? 0) > 0) {
        n++;
        suffix = `-${n}`;
      }
      await createPartitionInExistingRank(db, `${cl}-${name}${suffix}`, rankid);
    }
  }

  const sortorder = await db.value<number>('SELECT 1 + MAX(sortorder) FROM Ranks WHERE classid = :classid', { classid }) ?? 1;
  await db.run('UPDATE Ranks SET sortorder = :sortorder WHERE rankid = :rankid', { sortorder, rankid });
  await recordAction(db, { action: 'rank.*create', rank: name, rankid, classid });
  return rankid;
}

export async function findOrCreatePartition(db: TypedDb, rawName: string): Promise<number> {
  const name = trimWhitespace(rawName);
  const existing = await db.value<number>('SELECT partitionid FROM Partitions WHERE name = :name', { name });
  if (existing !== undefined) return existing;

  let rankid: number;
  if (groupFormationRule(await Settings.load(db)) === 'one-group') {
    const minClassId = await db.value<number>('SELECT MIN(classid) FROM Classes') ?? 0;
    rankid = await findOrCreateRank(db, name, minClassId, false);
  } else {
    const classid = await findOrCreateClass(db, name);
    rankid = await findOrCreateRank(db, name, classid, false);
  }
  await db.run(
    'INSERT INTO Partitions(name, rankid, sortorder) VALUES(:name, :rankid,'
    + ' (SELECT 1 + COALESCE(MAX(sortorder), COUNT(*)) FROM Partitions))',
    { name, rankid },
  );
  const partitionid = (await db.value<number>('SELECT partitionid FROM Partitions WHERE name = :name', { name }))!;
  await recordAction(db, { action: 'partition.*create', partitionid, name, rankid });
  return partitionid;
}

export interface NewRacerInput {
  firstname?: string | null;
  lastname?: string | null;
  carnumber?: string | number | null;
  carname?: string | null;
  note_from?: string | null;
  exclude?: boolean;
  partition?: string | null;
  partitionid?: number | null;
  classid?: number | null;
  rankid?: number | null;
}

/** Hosted: refuses when the race already has as many racers as its cap (the site admin can raise it). */
export async function checkRacerCap(db: TypedDb, adding = 1): Promise<void> {
  const cap = currentRace()?.maxRacers;
  if (cap === undefined) return;
  const have = Number(await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo') ?? 0);
  if (have + adding > cap) {
    refuse('racer-cap', `This race can have up to ${cap} racers. Ask the site's organizer if you need more.`, { cap, have }, 409);
  }
}

export async function insertNewRacer(db: TypedDb, values: NewRacerInput, warn: (w: string[]) => void): Promise<number> {
  return await db.transaction(async () => {
    await checkRacerCap(db);
    let classid = values.classid ?? null;
    let rankid = values.rankid ?? null;
    let partitionid = values.partitionid ?? null;

    if (classid === null && rankid !== null) {
      classid = await db.value<number>('SELECT classid FROM Ranks WHERE rankid = :rankid', { rankid }) ?? null;
    }
    if (partitionid === null && (values.partition === undefined || values.partition === null) && classid !== null) {
      partitionid = await db.value<number>(
        'SELECT partitionid FROM Partitions WHERE name = (SELECT class FROM Classes WHERE classid = :classid)',
        { classid },
      ) ?? null;
    }
    if (partitionid === null) {
      const partName = values.partition && trimWhitespace(values.partition) !== '' ? values.partition : DEFAULT_PARTITION_NAME;
      partitionid = await findOrCreatePartition(db, partName);
    }

    let carnumber: string | number | null = values.carnumber ?? null;
    if (carnumber === null || String(carnumber) === '') {
      carnumber = await nextCarNumberForPartition(db, partitionid);
    }

    const carnoCount = await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE carnumber = :carnumber', {
      carnumber: carnumber === null ? '' : String(carnumber),
    }) ?? 0;
    if (carnoCount > 0) {
      warn([`Duplicate car number ${carnumber === null ? '' : String(carnumber)}`]);
    }

    if (classid === null) {
      const row = await db.one<{ classid: number; rankid: number }>(
        'SELECT classid, rankid FROM Ranks WHERE rankid = (SELECT rankid FROM Partitions WHERE partitionid = :partitionid)',
        { partitionid },
      );
      classid = row?.classid ?? null;
      rankid = row?.rankid ?? null;
    }

    const firstname = trimWhitespace(values.firstname);
    const lastname = trimWhitespace(values.lastname);
    const carnoTrimmed = trimWhitespace(carnumber);
    const carname = trimWhitespace(values.carname);
    const note = trimWhitespace(values.note_from);
    const exclude = values.exclude ? 1 : 0;

    const racerid = Number(await db.value<number>(
      'INSERT INTO RegistrationInfo (carnumber, lastname, firstname, carname, note, partitionid, rankid, classid, exclude)'
      + ' VALUES(:carnumber, :lastname, :firstname, :carname, :note, :partitionid, :rankid, :classid, :exclude)'
      + ' RETURNING racerid',
      {
        carnumber: carnoTrimmed,
        carname,
        note,
        firstname,
        lastname,
        partitionid,
        rankid,
        classid,
        exclude,
      },
    ));
    await fillInMissingRosterEntries(db);
    await recordAction(db, {
      action: 'racer.*create',
      racerid,
      firstname,
      lastname,
      carnumber: carnoTrimmed,
      carname,
      note_from: note,
      partitionid,
      classid,
      rankid,
      exclude,
    });
    return racerid;
  });
}

export async function barcodeToRacerId(
  db: TypedDb,
  raw: string | null | undefined,
  warn: (w: string[]) => void,
): Promise<{ racerid: number; created: boolean }> {
  const barcode = trimWhitespace(raw);
  if (barcode.startsWith('PWDid')) {
    const racerid = toIntOrZero(barcode.slice(5));
    const found = await db.value<number>('SELECT racerid FROM RegistrationInfo WHERE racerid = :racerid', { racerid });
    return { racerid: found ?? 0, created: false };
  }
  if (barcode.startsWith('PWDwi')) {
    const carno = toIntOrZero(barcode.slice(5));
    let created = false;
    const count = await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE carnumber = :carno', { carno: String(carno) }) ?? 0;
    if (count === 0) {
      const { mult, smallest } = await parseCarNumbering(db);
      let partitionid: number | null = null;
      if (mult > 0) {
        const century = Math.trunc((carno - smallest) / mult) + 1;
        partitionid = await db.value<number>(
          'SELECT partitionid FROM Partitions WHERE sortorder = (SELECT MAX(sortorder) FROM Partitions WHERE sortorder <= :century)',
          { century },
        ) ?? null;
      }
      await insertNewRacer(db, { firstname: 'Walk-In', lastname: String(carno), carnumber: carno, partitionid }, warn);
      created = true;
    }
    const racerid = await db.value<number>('SELECT racerid FROM RegistrationInfo WHERE carnumber = :carno', { carno: String(carno) }) ?? 0;
    return { racerid, created };
  }
  if (barcode.startsWith('PWD')) {
    const carno = barcode.slice(3);
    const count = await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE carnumber = :carno', { carno }) ?? 0;
    if (count === 1) {
      const racerid = await db.value<number>('SELECT racerid FROM RegistrationInfo WHERE carnumber = :carno', { carno }) ?? 0;
      return { racerid, created: false };
    }
  }
  return { racerid: 0, created: false };
}

export function jsonTableRow(photos: Photos, row: Record<string, unknown>, rowno: unknown): Record<string, unknown> {
  const v = (k: string): SqlValue => (row[k] ?? null) as SqlValue;
  return {
    racerid: v('racerid'),
    rowno,
    denscheduled: parseBoolFlag(v('denscheduled')),
    exclude: parseBoolFlag(v('exclude')),
    partitionid: v('partitionid'),
    partition: v('partition_name'),
    partition_sortorder: v('partition_sortorder'),
    note: v('note'),
    classid: v('classid'),
    class: v('class'),
    rankid: v('rankid'),
    rank: v('rank'),
    rankseq: v('rankseq'),
    carnumber: v('carnumber'),
    headshot: parseBoolFlag(v('imagefile')) ? photos.head().lookupOrAny('200x200')!.urlForRow(row) : 'img/photo-headshot.png',
    carphoto: parseBoolFlag(v('carphoto')) ? photos.car().lookupOrAny('200x200')!.urlForRow(row) : 'img/photo-car.png',
    firstname: v('firstname'),
    lastname: v('lastname'),
    carname: v('carname'),
    scheduled: parseBoolFlag(v('scheduled')),
    passed: parseBoolFlag(v('passedinspection')),
    xbs: v('xbs'),
  };
}

export async function jsonTableRowForId(db: TypedDb, photos: Photos, racerid: number): Promise<Record<string, unknown>> {
  const row: Record<string, unknown> = await db.one<Record<string, unknown>>(
    CHECKIN_TABLE_SELECT_FROM + ' WHERE RegistrationInfo.racerid = :racerid',
    { racerid, xbs_award_name: await xbsAwardName(db) },
  ) ?? {};
  const { ranks } = await classesAndRanks(db);
  row.rankseq = ranks.get(String(row.rankid ?? ''))?.seq ?? null;
  const useGroupsVal = (await db.value<number>('SELECT COUNT(*) FROM Classes') ?? 0) > 1;
  return jsonTableRow(photos, row, useGroupsVal);
}
