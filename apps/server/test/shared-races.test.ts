// The hosted version's shared tables (DERBYNEXT_HOSTED=1 with
// DERBYNEXT_POSTGRES): races in the same tables keep apart. Each numbers its
// own ids from 1, sees and changes only its own rows (row-level security,
// even when SQL names the real tables), and resetting one leaves the others.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hosted, scratchPgRace } from '../src/db/race-db.ts';
import { SQL_SCRIPTS } from '../src/db/sql-scripts.ts';
import type { PgDb } from '../src/db/pg-db.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

async function race(): Promise<PgDb> {
  const db = (await scratchPgRace())!;
  for (const stmt of SQL_SCRIPTS.schema!) await db.exec(stmt);
  return db;
}

const racers = async (db: PgDb) => (await db.all<{ racerid: number; lastname: string }>(
  'SELECT racerid, lastname FROM RegistrationInfo ORDER BY racerid')).map((r) => `${r.racerid}:${r.lastname}`);

async function addRacer(db: PgDb, lastname: string): Promise<number> {
  return Number(await db.value<number>(
    "INSERT INTO RegistrationInfo (carnumber, lastname, firstname, classid, rankid, partitionid) VALUES (101, :lastname, 'A', 1, 1, 1) RETURNING racerid",
    { lastname }));
}

test('two races in the same tables number their own ids and see only their own rows', { skip }, async () => {
  const a = await race();
  const b = await race();
  assert.notEqual(a.raceId, b.raceId);
  assert.equal(await addRacer(a, 'Ames'), 1);
  assert.equal(await addRacer(a, 'Avery'), 2);
  assert.equal(await addRacer(b, 'Baker'), 1, 'race b starts at 1 too');
  assert.deepEqual(await racers(a), ['1:Ames', '2:Avery']);
  assert.deepEqual(await racers(b), ['1:Baker']);
  // As SQLite does: deleting the last racer frees its id for the next one
  await a.run('DELETE FROM RegistrationInfo WHERE racerid = 2');
  assert.equal(await addRacer(a, 'Abbot'), 2);
  // The same updates touch only the race's own rows
  await b.run("UPDATE RegistrationInfo SET lastname = 'Changed'");
  assert.deepEqual(await racers(a), ['1:Ames', '2:Abbot']);
  // Settings are per race too
  await a.run("INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('only-a', 'yes')");
  assert.equal(await b.value("SELECT COUNT(*) FROM RaceInfo WHERE itemkey = 'only-a'"), 0);
});

test("SQL that names the real tables still can't reach another race", { skip }, async () => {
  const a = await race();
  const b = await race();
  await addRacer(a, 'Secret');
  assert.equal(await b.value('SELECT COUNT(*) FROM derby_data.registrationinfo'), 0);
  assert.equal(await b.value("SELECT COUNT(*) FROM derby_data.registrationinfo WHERE lastname = 'Secret'"), 0);
  await assert.rejects(b.run(
    "INSERT INTO derby_data.registrationinfo (race_id, racerid, carnumber, lastname, firstname, classid, rankid, partitionid) VALUES (:race, 99, 1, 'X', 'Y', 1, 1, 1)",
    { race: a.raceId }), /row-level security/);
  await b.run(`UPDATE derby_data.registrationinfo SET lastname = 'Hacked' WHERE race_id = ${a.raceId}`);
  await b.run(`DELETE FROM derby_data.registrationinfo WHERE race_id = ${a.raceId}`);
  assert.deepEqual(await racers(a), ['1:Secret']);
  // The list of races isn't for races to read
  await assert.rejects(b.all('SELECT * FROM derby_data.races'), /permission denied/);
});

test("resetting a race (DerbyNet's schema script) empties only that race", { skip }, async () => {
  const a = await race();
  const b = await race();
  await addRacer(a, 'Kept');
  await addRacer(b, 'Gone');
  for (const stmt of SQL_SCRIPTS.schema!) await b.exec(stmt);
  assert.deepEqual(await racers(b), []);
  assert.deepEqual(await racers(a), ['1:Kept']);
  assert.equal(await b.value("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'schema'"), '10', 'the script set the race up again');
  assert.ok(await b.tableExists('Kiosks'));
});
