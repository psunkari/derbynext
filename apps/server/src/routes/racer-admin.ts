// Racers: adding them (one at a time, or imported from a spreadsheet), changing
// many at once, their photos, and importing past results.

import { racerName, heatName } from '../domain/race-events.ts';
import { action, field, refuse } from '../calls/define.ts';
import type { SqlValue, TypedDb } from '../db/typed-db.ts';
import { currentSchema } from '../db/schema.ts';
import { assignPhoto, deletePhoto } from '../domain/photo-library.ts';
import { Photos } from '../domain/photos.ts';
import {
  insertNewRacer,
  jsonTableRowForId,
  nextCarNumbers,
  parseCarNumbering,
  trimWhitespace,
} from '../domain/racers.ts';
import { Permission } from '../session/permissions.ts';

/** The row's id, matched by readFields (":column" → value), made from writeFields if there isn't one. */
async function getOrCreateId(
  db: TypedDb,
  idfield: string,
  table: string,
  readFields: Record<string, SqlValue>,
  writeFields: Record<string, SqlValue> | null = null,
): Promise<number> {
  const write = writeFields ?? readFields;
  const readSql = `SELECT ${idfield} FROM ${table}`
    + Object.keys(readFields).map((p, i) => `${i === 0 ? ' WHERE ' : ' AND '}${p.slice(1)} = ${p}`).join('');
  let id = await db.value<number>(readSql, readFields);
  if (!id) {
    const keys = Object.keys(write);
    await db.run(`INSERT INTO ${table}(${keys.map((k) => k.slice(1)).join(', ')}) VALUES (${keys.join(', ')})`, write);
    id = await db.value<number>(readSql, readFields);
  }
  if (!id) refuse('unable', `Unable to create entry in ${table} table.`);
  return id;
}

async function newSortorderValue(db: TypedDb, table: string): Promise<number> {
  return await db.value<number>(`SELECT 1 + COALESCE(MAX(sortorder), 0) FROM ${table}`) ?? 1;
}

function asBoolean(raw: string): boolean {
  const v = trimWhitespace(raw);
  if (v === '1') return true;
  if (v === '0' || v === '') return false;
  return v.toLowerCase()[0] !== 'n';
}

/** A racer from an imported spreadsheet row; the name as first and last, or as one "first-last" field. */
export const racerImport = action({
  name: 'racer.import',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {
    'first-last': field.optText(),
    firstname: field.optText(),
    lastname: field.optText(),
    carnumber: field.textOr(''),
    carname: field.textOr(''),
    note_from: field.optText(),
    exclude: field.optText(),
    partition: field.optText(),
  },
  async run({ db, log }, input) {
    let { firstname, lastname } = input;
    if (input['first-last'] !== undefined) {
      const firstLast = trimWhitespace(input['first-last']);
      const comma = firstLast.indexOf(',');
      const space = firstLast.lastIndexOf(' ');
      if (comma >= 0) [lastname, firstname] = [firstLast.slice(0, comma), firstLast.slice(comma + 1)];
      else if (space >= 0) [firstname, lastname] = [firstLast.slice(0, space), firstLast.slice(space + 1)];
      else [firstname, lastname] = ['', firstLast];
    }
    if (lastname === undefined) refuse('missingrequired', 'Missing required field lastname.');
    if (firstname === undefined) refuse('missingrequired', 'Missing required field firstname.');
    let warnings: string[] | undefined;
    const racerid = await insertNewRacer(db, {
      firstname,
      lastname,
      carnumber: input.carnumber,
      carname: input.carname,
      note_from: input.note_from ?? null,
      exclude: input.exclude !== undefined ? asBoolean(input.exclude) : false,
      partition: input.partition !== undefined ? trimWhitespace(input.partition) : undefined,
    }, (w) => { warnings = w; });
    log(`Imported racer ${await racerName(db, racerid)}`);
    return { ...(warnings ? { warnings } : {}), racerid };
  },
});

/** Makes a photo in the folder a racer's (or, with no photo, takes theirs away). */
export const photoAssign = action({
  name: 'photo.assign',
  permission: Permission.AssignRacerImage,
  ready: currentSchema,
  input: { repo: field.oneOf(['head', 'car'], 'head'), racer: field.id(), photo: field.optText() },
  async run({ db, session }, input) {
    const repo = (await Photos.load(db, session.cwd)).repository(input.repo)!;
    if (!await assignPhoto(db, repo, input.racer, input.photo ?? null)) refuse('nosuchfile', `Image ${input.photo} not found.`);
  },
});

/** One heat result from another race's results (one lane of one heat). */
export const resultImport = action({
  name: 'result.import',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {
    class: field.text(), lastname: field.text(), firstname: field.text(), carnumber: field.textOr(''), carname: field.textOr(''),
    round: field.id(), heat: field.id(), lane: field.id(),
    finishtime: field.optNumber(), finishplace: field.optInt(), completed: field.optText(),
  },
  async run({ db }, input) {
    const cls = input.class;
    const classid = await getOrCreateId(db, 'classid', 'Classes', { ':class': cls },
      { ':class': cls, ':sortorder': await newSortorderValue(db, 'Classes') });
    const rankid = await getOrCreateId(db, 'rankid', 'Ranks', { ':classid': classid },
      { ':rank': cls, ':classid': classid, ':sortorder': await newSortorderValue(db, 'Ranks') });
    const partitionid = await getOrCreateId(db, 'partitionid', 'Partitions', { ':rankid': rankid },
      { ':name': cls, ':rankid': rankid, ':sortorder': await newSortorderValue(db, 'Partitions') });
    const who = { ':lastname': input.lastname, ':firstname': input.firstname, ':carnumber': input.carnumber, ':classid': classid };
    const racerid = await getOrCreateId(db, 'racerid', 'RegistrationInfo', who, {
      ...who, ':carname': input.carname, ':partitionid': partitionid, ':rankid': rankid, ':passedinspection': 1, ':exclude': 0,
    });
    const roundid = await getOrCreateId(db, 'roundid', 'Rounds', { ':round': input.round, ':classid': classid });
    await getOrCreateId(db, 'resultid', 'RaceChart', {
      ':classid': classid, ':roundid': roundid, ':heat': input.heat, ':lane': input.lane, ':racerid': racerid,
      ':finishtime': input.finishtime ?? null, ':finishplace': input.finishplace ?? null, ':completed': input.completed ?? null,
    });
    await getOrCreateId(db, 'rosterid', 'Roster', { ':roundid': roundid, ':classid': classid, ':racerid': racerid });
  },
});

/**
 * Changes many racers at once: who is all, d<partitionid>, c<classid> or
 * r<rankid>; what is their car numbers (from start, or auto by den),
 * check-in, or eligibility for awards.
 */
export const racerBulk = action({
  name: 'racer.bulk',
  permission: Permission.EditRacer,
  ready: currentSchema,
  input: {
    who: field.text(),
    what: field.oneOf(['number', 'checkin', 'eligibility']),
    auto: field.bool(false),
    start: field.int(0),
    value: field.bool(true),
  },
  async run({ db, hasPermission, log }, input) {
    const m = /^(all)$|^([dcr])(\d+)$/.exec(input.who);
    if (!m) refuse('who', `Unrecognized 'who' parameter: ${input.who}`);
    const column = m[1] ? null : ({ d: 'partitionid', c: 'classid', r: 'rankid' } as const)[m[2] as 'd' | 'c' | 'r'];
    const racers = await db.all<{ racerid: number; partitionid: number }>(
      'SELECT racerid, partitionid FROM RegistrationInfo' + (column ? ` WHERE ${column} = :id` : '') + ' ORDER BY racerid',
      column ? { id: Number(m[3]) } : {},
    );

    if (input.what === 'number') {
      let next: (partitionid: number) => number | null;
      if (input.auto) {
        const { mult, smallest } = await parseCarNumbering(db);
        if (mult === 0) {
          let n = smallest;
          next = () => n++;
        } else {
          const bases = new Map((await db.all<{ partitionid: number; base: number }>(
            'SELECT partitionid, :smallest + (sortorder - 1) * :mult AS base FROM Partitions', { mult, smallest },
          )).map((r) => [Number(r.partitionid), Number(r.base)]));
          next = (partitionid) => {
            const n = bases.get(partitionid) ?? null;
            bases.set(partitionid, n === null ? 1 : n + 1);
            return n;
          };
        }
      } else {
        let n = input.start;
        next = () => n++;
      }
      for (const r of racers) {
        await db.run('UPDATE RegistrationInfo SET carnumber = :carnumber WHERE racerid = :racerid', { carnumber: next(r.partitionid), racerid: r.racerid });
      }
    } else if (input.what === 'checkin') {
      if (!input.value && !hasPermission(Permission.RevertCheckIn)) refuse('notauthorized', 'Not authorized -- please see race coordinator.', { reload: true }, 403);
      for (const { racerid } of racers) {
        const raced = await db.value<number>(
          'SELECT COUNT(*) FROM RaceChart WHERE roundid IN (SELECT DISTINCT roundid FROM RaceChart'
          + ' WHERE racerid = :racerid) AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)',
          { racerid },
        ) ?? 0;
        if (raced !== 0) refuse('alreadyscheduled', 'Schedule data already exists for this racer', { reload: true });
        await db.run('UPDATE RegistrationInfo SET passedinspection = :value WHERE racerid = :racerid', { value: input.value ? 1 : 0, racerid });
      }
    } else {
      for (const { racerid } of racers) {
        await db.run('UPDATE RegistrationInfo SET exclude = :value WHERE racerid = :racerid', { value: input.value ? 0 : 1, racerid });
      }
    }
    const n = `${racers.length} racer${racers.length === 1 ? '' : 's'}`;
    log(input.what === 'number' ? `Renumbered ${n}`
      : input.what === 'checkin' ? `${input.value ? 'Checked in' : 'Cancelled the check-in of'} ${n}`
      : `Made ${n} ${input.value ? 'eligible' : 'ineligible'} for awards`);
    return { reload: true };
  },
});

/** A new racer from the Check-In page, with the row to show and the next car numbers. */
export const racerAdd = action({
  name: 'racer.add',
  permission: Permission.RegisterNewRacer,
  ready: currentSchema,
  input: {
    firstname: field.textOr(''), lastname: field.textOr(''), carno: field.textOr(''), carname: field.textOr(''),
    note_from: field.optText(), partitionid: field.int(0), exclude: field.bool(false),
  },
  async run({ db, session, log }, input) {
    let warnings: string[] | undefined;
    const racerid = await insertNewRacer(db, {
      firstname: input.firstname,
      lastname: input.lastname,
      carnumber: input.carno,
      carname: input.carname,
      note_from: input.note_from ?? null,
      partitionid: input.partitionid > 0 ? input.partitionid : null,
      exclude: input.exclude,
    }, (w) => { warnings = w; });
    log(`Added racer ${await racerName(db, racerid)}`);
    return {
      ...(warnings ? { warnings } : {}),
      'new-row': await jsonTableRowForId(db, await Photos.load(db, session.cwd), racerid),
      'car-numbers': await nextCarNumbers(db),
    };
  },
});

/** Deletes a photo file (and its scaled copies), and takes it from whoever had it. */
export const photoDelete = action({
  name: 'photo.delete',
  permission: Permission.AssignRacerImage,
  ready: currentSchema,
  input: { repo: field.oneOf(['head', 'car'], 'head'), photo: field.text() },
  async run({ db, session }, input) {
    if (!/^[^/\\]+$/.test(input.photo) || input.photo === '.' || input.photo === '..') refuse('bad-input', 'Bad photo name.');
    const photos = await Photos.load(db, session.cwd);
    await deletePhoto(db, input.repo === 'car' ? photos.car() : photos.head(), session.cwd, input.photo);
  },
});

export const racerAdminCalls = [racerImport, photoAssign, resultImport, racerBulk, racerAdd, photoDelete] as const;
