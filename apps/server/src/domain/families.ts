// Family sign-up (DerbyNext): parents add their own racers from a link the
// organizer shares. A family is a random key kept in the parent's browser
// (a cookie); each racer a family adds is theirs, and a family only ever
// sees and changes its own racers. The table lives beside DerbyNet's and
// is made the first time a family signs up.

import { createHmac, randomBytes } from 'node:crypto';
import { Settings } from '../db/settings.ts';
import { publicPhones } from './phones.ts';
import { sqlDateTime, type TypedDb } from '../db/typed-db.ts';
import { awardsForPresentation } from './awards.ts';
import { fillInMissingRosterEntries, insertNewRacer } from './racers.ts';

const TABLE = 'DerbyNextFamilyRacers';
/** The table, made when first needed (also part of the hosted version's shared schema). */
export const FAMILIES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${TABLE} (racerid INTEGER PRIMARY KEY, family TEXT NOT NULL, added DATETIME)`;

export function newFamilyKey(): string {
  return randomBytes(12).toString('base64url');
}

export function isFamilyKey(key: string | null | undefined): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9_-]{16}$/.test(key);
}

async function ensureTable(db: TypedDb): Promise<void> {
  await db.exec(FAMILIES_TABLE_SQL);
}

async function hasTable(db: TypedDb): Promise<boolean> {
  return await db.tableExists(TABLE);
}

/** Whether sign-up is open: the organizer turned it on, at a race that uses families' phones. */
export function signupOpen(settings: Settings): boolean {
  return publicPhones(settings) && settings.boolean('derbynext-signup');
}

export interface FamilyRacer {
  racerid: number;
  firstname: string;
  lastname: string;
  carnumber: string | number;
  carname: string;
  group: string;
  checkedIn: boolean;
  carphoto: string | null;
}

export async function familyRacers(db: TypedDb, family: string): Promise<FamilyRacer[]> {
  if (!await hasTable(db)) return [];
  return (await db.all<Record<string, unknown>>(
    `SELECT r.racerid, r.firstname, r.lastname, r.carnumber, r.carname, r.passedinspection, r.carphoto, p.name AS grp
     FROM ${TABLE} f JOIN RegistrationInfo r USING (racerid) LEFT JOIN Partitions p USING (partitionid)
     WHERE f.family = :family ORDER BY f.added, r.racerid`, { family }))
    .map((r) => ({
      racerid: Number(r.racerid),
      firstname: String(r.firstname ?? ''),
      lastname: String(r.lastname ?? ''),
      carnumber: (r.carnumber as string | number | null) ?? '',
      carname: String(r.carname ?? ''),
      group: String(r.grp ?? ''),
      checkedIn: Number(r.passedinspection ?? 0) === 1,
      carphoto: r.carphoto ? String(r.carphoto) : null,
    }));
}

export async function familyOwns(db: TypedDb, family: string, racerid: number): Promise<boolean> {
  return await hasTable(db)
    && (await db.value<number>(`SELECT COUNT(*) FROM ${TABLE} WHERE family = :family AND racerid = :racerid`, { family, racerid }) ?? 0) > 0;
}

/** How many racers families have signed up. */
export async function signedUpCount(db: TypedDb): Promise<number> {
  return await hasTable(db)
    ? await db.value<number>(`SELECT COUNT(*) FROM ${TABLE} JOIN RegistrationInfo USING (racerid)`) ?? 0
    : 0;
}

export interface FamilyRacerInput { firstname: string; lastname: string; group: string; carname: string }

export class SignupError extends Error {}

async function check(db: TypedDb, input: FamilyRacerInput): Promise<number> {
  const first = input.firstname.trim();
  const last = input.lastname.trim();
  if (!first || !last) throw new SignupError('Enter the racer’s first and last name.');
  if (first.length > 50 || last.length > 50 || input.carname.trim().length > 60) throw new SignupError('That name is too long.');
  // Only the plan's groups: a family can't make new ones
  const partitionid = await db.value<number>('SELECT partitionid FROM Partitions WHERE name = :name', { name: input.group });
  if (!partitionid) throw new SignupError('Choose one of the groups.');
  return partitionid;
}

export async function addFamilyRacer(db: TypedDb, family: string, input: FamilyRacerInput): Promise<number> {
  return await db.transaction(async () => {
    const partitionid = await check(db, input);
    await ensureTable(db);
    const racerid = await insertNewRacer(db, {
      firstname: input.firstname, lastname: input.lastname, carname: input.carname, partitionid,
    }, () => {});
    await db.run(`INSERT INTO ${TABLE} (racerid, family, added) VALUES (:racerid, :family, :now)`,
      { racerid, family, now: sqlDateTime() });
    return racerid;
  });
}

/** Changes a family's racer, before check-in only (after that the check-in table has it). */
export async function editFamilyRacer(db: TypedDb, family: string, racerid: number, input: FamilyRacerInput): Promise<void> {
  if (!await familyOwns(db, family, racerid)) throw new SignupError('That racer isn’t one of yours.');
  if (await db.value<number>('SELECT passedinspection FROM RegistrationInfo WHERE racerid = :racerid', { racerid }) === 1) {
    throw new SignupError('This racer has checked in; ask at the check-in table to change anything.');
  }
  const partitionid = await check(db, input);
  const moved = await db.value<number>('SELECT partitionid FROM RegistrationInfo WHERE racerid = :racerid', { racerid }) !== partitionid;
  await db.run('UPDATE RegistrationInfo SET firstname = :first, lastname = :last, carname = :carname WHERE racerid = :racerid',
    { first: input.firstname.trim(), last: input.lastname.trim(), carname: input.carname.trim(), racerid });
  if (moved) {
    // Before check-in nothing is scheduled, so the racer just moves to the new group's first round
    const row = await db.one<{ classid: number; rankid: number }>(
      'SELECT classid, rankid FROM Ranks WHERE rankid = (SELECT rankid FROM Partitions WHERE partitionid = :partitionid)',
      { partitionid });
    await db.run('UPDATE RegistrationInfo SET partitionid = :partitionid, classid = :classid, rankid = :rankid WHERE racerid = :racerid',
      { partitionid, classid: row?.classid ?? null, rankid: row?.rankid ?? null, racerid });
    await db.run('DELETE FROM Roster WHERE racerid = :racerid', { racerid });
    await fillInMissingRosterEntries(db);
  }
}

export async function removeFamilyRacer(db: TypedDb, family: string, racerid: number): Promise<void> {
  if (!await familyOwns(db, family, racerid)) throw new SignupError('That racer isn’t one of yours.');
  if (await db.value<number>('SELECT passedinspection FROM RegistrationInfo WHERE racerid = :racerid', { racerid }) === 1) {
    throw new SignupError('This racer has checked in; ask at the check-in table.');
  }
  if ((await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE racerid = :racerid', { racerid }) ?? 0) > 0) {
    throw new SignupError('This racer is already in the racing order; ask at the check-in table.');
  }
  await db.run('DELETE FROM Roster WHERE racerid = :racerid', { racerid });
  await db.run('DELETE FROM RegistrationInfo WHERE racerid = :racerid', { racerid });
  await db.run(`DELETE FROM ${TABLE} WHERE racerid = :racerid`, { racerid });
}

// ---- Following a family's own racer ----

export interface RacerHeat { group: string; round: number; heat: number; lane: number; time: number | null; place: number | null }
export interface RacerFollow {
  /** The racer's next heat, and how many heats are left before it in the current group */
  next: (RacerHeat & { heatsAway: number | null; now: boolean }) | null;
  /** The racer's own finished heats */
  results: RacerHeat[];
  heatsLeft: number;
}

/** One racer's heats: next up and done. Only this racer's own times and places. */
export async function followRacer(db: TypedDb, racerid: number): Promise<RacerFollow> {
  const rows = await db.all<{ roundid: number; class: string; round: number; heat: number; lane: number;
    finishtime: number | null; finishplace: number | null; completed: string | null }>(
    `SELECT RaceChart.roundid, Classes.class, Rounds.round, heat, lane, finishtime, finishplace, completed
     FROM RaceChart JOIN Rounds USING (roundid) JOIN Classes ON Classes.classid = Rounds.classid
     WHERE racerid = :racerid ORDER BY Classes.sortorder, Rounds.round, heat`, { racerid });
  const done = (r: { completed: string | null; finishtime: number | null; finishplace: number | null }) =>
    Boolean(r.completed) || r.finishtime !== null || r.finishplace !== null;
  const heat = (r: (typeof rows)[number]): RacerHeat => ({
    group: r.class, round: Number(r.round), heat: Number(r.heat), lane: Number(r.lane),
    time: r.finishtime === null ? null : Number(r.finishtime), place: r.finishplace === null ? null : Number(r.finishplace),
  });
  const upcoming = rows.filter((r) => !done(r));
  let next: RacerFollow['next'] = null;
  if (upcoming[0]) {
    const u = upcoming[0];
    const currentRound = Number(await db.value<string>("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'RoundID' ORDER BY raceinfoid") ?? -1);
    const currentHeat = Number(await db.value<string>("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'Heat' ORDER BY raceinfoid") ?? -1);
    const sameRound = Number(u.roundid) === currentRound;
    next = {
      ...heat(u),
      now: sameRound && Number(u.heat) === currentHeat,
      heatsAway: sameRound ? Math.max(0, Number(u.heat) - currentHeat) : null,
    };
  }
  return { next, results: rows.filter(done).map(heat), heatsLeft: upcoming.length };
}

/** The family a racer belongs to, made for them if they have none (for racers added at the door). */
export async function familyForRacer(db: TypedDb, racerid: number): Promise<string | null> {
  if ((await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE racerid = :racerid', { racerid }) ?? 0) === 0) return null;
  await ensureTable(db);
  const found = await db.value<string>(`SELECT family FROM ${TABLE} WHERE racerid = :racerid`, { racerid });
  if (found) return found;
  const family = newFamilyKey();
  await db.run(`INSERT INTO ${TABLE} (racerid, family, added) VALUES (:racerid, :family, :now)`, { racerid, family, now: sqlDateTime() });
  return family;
}

// ---- Results to share, once the organizer shares them ----

/** Whether the organizer has shared results with families (after the awards, so nothing is spoiled). */
export function resultsShared(settings: Settings): boolean {
  return publicPhones(settings) && settings.boolean('derbynext-share-results');
}

export interface RacerSummary {
  heats: number;
  best: number | null;
  average: number | null;
  /** Awards this racer won (speed trophies and others) */
  awards: string[];
}

export async function racerSummary(db: TypedDb, racerid: number): Promise<RacerSummary> {
  const times = (await db.all<{ t: number }>(
    'SELECT finishtime AS t FROM RaceChart WHERE racerid = :racerid AND finishtime > 0 AND finishtime < 9.99', { racerid }))
    .map((r) => Number(r.t));
  const heats = Number(await db.value<number>(
    'SELECT COUNT(*) FROM RaceChart WHERE racerid = :racerid AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)', { racerid }) ?? 0);
  const awards = (await awardsForPresentation(db)).awards.filter((a) => Number(a.racerid) === racerid).map((a) => a.awardname);
  return {
    heats,
    best: times.length ? Math.min(...times) : null,
    average: times.length ? Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 1000) / 1000 : null,
    awards,
  };
}

// ---- Family codes, printed on check-in cards ----
//
// Off unless the organizer turns them on (Families page): they only work
// where families' phones can reach the server, on the venue's Wi-Fi or at
// a fixed address, and that depends on the race's network.

/** Whether this race uses family codes (enabled automatically whenever families' phones are enabled). */
export function familyCodesOn(settings: Settings): boolean {
  return publicPhones(settings);
}

//
// A card carries a short code rather than a link: cards are printed before
// race day, and the server's address on the venue's network isn't known
// until then. A parent opens the sign-up page (from the QR code on a
// screen at the race) and types the code. Codes come from the racer's id
// and a secret kept with the race, so printing writes nothing.

/** Letters and digits that can't be mistaken for one another (no 0, O, 1, I). */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

async function codeSecret(db: TypedDb): Promise<string> {
  const settings = await Settings.load(db);
  return settings.getOrCreate('derbynext-family-secret', () => randomBytes(32).toString('hex'), (v) => v.length >= 32);
}

function rawCode(secret: string, racerid: number): string {
  const digest = createHmac('sha256', secret).update(`family-code:${racerid}`).digest();
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[digest[i]! % CODE_ALPHABET.length];
  return code;
}

/** A racer's family code as printed: "K7Q-4PX". */
export async function familyCode(db: TypedDb, racerid: number): Promise<string> {
  const code = rawCode(await codeSecret(db), racerid);
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/** What a parent typed, as a code: capitals, without spaces or dashes; null if it can't be one. */
export function normalizeCode(text: string): string | null {
  const code = text.toUpperCase().replace(/[\s-]/g, '');
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c)) ? code : null;
}

/** The racer a code belongs to, or null. */
export async function racerForCode(db: TypedDb, text: string): Promise<number | null> {
  const code = normalizeCode(text);
  if (!code) return null;
  const secret = await codeSecret(db);
  for (const { racerid } of await db.all<{ racerid: number }>('SELECT racerid FROM RegistrationInfo')) {
    if (rawCode(secret, Number(racerid)) === code) return Number(racerid);
  }
  return null;
}

/**
 * The family a code brings this browser into: the racer's family if they
 * have one; otherwise the racer joins this browser's family (a parent who
 * signed up one child online and brought another to the door), or a new
 * one. Null if the code is no racer's.
 */
export async function familyFromCode(db: TypedDb, text: string, browserFamily: string | null): Promise<string | null> {
  const racerid = await racerForCode(db, text);
  if (racerid === null) return null;
  await ensureTable(db);
  const found = await db.value<string>(`SELECT family FROM ${TABLE} WHERE racerid = :racerid`, { racerid });
  if (found) return found;
  const family = isFamilyKey(browserFamily) ? browserFamily : newFamilyKey();
  await db.run(`INSERT INTO ${TABLE} (racerid, family, added) VALUES (:racerid, :family, :now)`, { racerid, family, now: sqlDateTime() });
  return family;
}
