// What happened during the race, in plain words, for the Race Log page: one
// line per event, written when it happens (calls say theirs with `history`
// in calls/define.ts; the timer's are written by routes/timer-message.ts).
//
// DerbyNet's own log (ActionHistory, the raw requests) is still written, so
// DerbyNet can read the race; races that began in DerbyNet show their earlier
// history from it (domain/derbynet-history.ts).

import { sqlDateTime, type TypedDb } from '../db/typed-db.ts';

const TABLE = 'DerbyNextEvents';
/** The table, made when first needed (also part of the hosted version's shared schema). */
export const RACE_EVENTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${TABLE} (eventid INTEGER PRIMARY KEY, at DATETIME NOT NULL, heat TEXT NOT NULL DEFAULT '', text TEXT NOT NULL)`;

export interface RaceEvent extends Record<string, unknown> {
  /** Local time, "2026-11-25 10:31:07". */
  at: string;
  /** The heat it was about, e.g. "Lions, heat 3", or "". */
  heat: string;
  text: string;
}

async function ensureTable(db: TypedDb): Promise<void> {
  await db.exec(RACE_EVENTS_TABLE_SQL);
}

export async function hasEvents(db: TypedDb): Promise<boolean> {
  return await db.tableExists(TABLE);
}

/** Writes one event; heat says which heat it was about, if one. Never fails the call it describes. */
export async function logEvent(db: TypedDb, text: string, heat = ''): Promise<void> {
  try {
    await ensureTable(db);
    await db.run(`INSERT INTO ${TABLE}(at, heat, text) VALUES(:now, :heat, :text)`, { now: sqlDateTime(), heat, text });
  } catch {
    // The log is a convenience; racing goes on without it
  }
}

/** The latest events, newest first. */
export async function recentEvents(db: TypedDb, limit: number): Promise<RaceEvent[]> {
  if (!await hasEvents(db)) return [];
  return await db.all<RaceEvent>(`SELECT at, heat, text FROM ${TABLE} ORDER BY eventid DESC LIMIT :limit`, { limit });
}

/** When the first event was written: earlier history belongs to DerbyNet. */
export async function firstEventTime(db: TypedDb): Promise<string | undefined> {
  if (!await hasEvents(db)) return undefined;
  return await db.value<string>(`SELECT MIN(at) FROM ${TABLE}`) ?? undefined;
}

/** "Lions, heat 3" or "Lions, round 2, heat 1": a round and heat as people say it. */
export async function heatName(db: TypedDb, roundid: unknown, heat: unknown): Promise<string> {
  const round = await db.one<{ class: string; round: number }>(
    'SELECT class, round FROM Rounds JOIN Classes USING (classid) WHERE roundid = :roundid',
    { roundid: Number(roundid) || 0 },
  );
  if (!round) return '';
  return `${round.class}${round.round === 1 ? '' : `, round ${round.round}`}${heat !== undefined && heat !== null && heat !== '' ? `, heat ${String(heat)}` : ''}`;
}

/** A racer as the log names them: "Ann Lee (#104, Lions)". */
export async function racerName(db: TypedDb, racerid: number): Promise<string> {
  const r = await db.one<{ firstname: string; lastname: string; carnumber: number | string | null; class: string | null }>(
    'SELECT firstname, lastname, carnumber, class FROM RegistrationInfo LEFT JOIN Classes USING (classid) WHERE racerid = :racerid',
    { racerid },
  );
  if (!r) return `racer ${racerid}`;
  const details = [r.carnumber !== null && r.carnumber !== '' ? `#${r.carnumber}` : '', r.class ?? ''].filter(Boolean).join(', ');
  return `${r.firstname} ${r.lastname}`.trim() + (details ? ` (${details})` : '');
}
