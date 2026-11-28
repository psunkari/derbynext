// Undo for a deleted racer: the racer's row and round entries are kept in
// memory (per race database) until the next delete, so a mistaken delete can
// be put back. Kept out of the database so the race data stays DerbyNet's.

import type { TypedDb } from '../db/typed-db.ts';
import { checkRacerCap } from './racers.ts';

const kept = new Map<string, string>();

async function raceKey(db: TypedDb): Promise<string> {
  return await db.location();
}

type Row = Record<string, unknown>;

export async function keepDeletedRacer(db: TypedDb, racerid: number): Promise<void> {
  const racer = (await db.all<Row>('SELECT * FROM RegistrationInfo WHERE racerid = :racerid', { racerid }))[0];
  if (!racer) return;
  const roster = await db.all<Row>('SELECT * FROM Roster WHERE racerid = :racerid', { racerid });
  kept.set(await raceKey(db), JSON.stringify({ racer, roster }));
}

async function insert(db: TypedDb, table: string, row: Row): Promise<void> {
  const columns = Object.keys(row).filter((c) => /^[a-z_]+$/i.test(c));
  await db.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`,
    Object.fromEntries(columns.map((c) => [c, row[c] as string | number | null])));
}

/** Puts back the racer deleted last; returns their name, or null if there is none to put back. */
export async function restoreDeletedRacer(db: TypedDb): Promise<string | null> {
  const text = kept.get(await raceKey(db));
  if (!text) return null;
  const { racer, roster } = JSON.parse(text) as { racer: Row; roster: Row[] };
  const racerid = Number(racer.racerid);
  if ((await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE racerid = :racerid', { racerid }) ?? 0) > 0) {
    kept.delete(await raceKey(db));
    return null;
  }
  await checkRacerCap(db, 1);
  await insert(db, 'RegistrationInfo', racer);
  for (const r of roster) await insert(db, 'Roster', r);
  kept.delete(await raceKey(db));
  return `${String(racer.firstname ?? '')} ${String(racer.lastname ?? '')}`.trim();
}
