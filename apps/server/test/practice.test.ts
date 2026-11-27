// The practice derby puts the race back exactly as it was.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Settings } from '../src/db/settings.ts';
import { SQL_SCRIPTS } from '../src/db/sql-scripts.ts';
import { SqliteDb, TypedDb } from '../src/db/typed-db.ts';
import { applyPlan } from '../src/domain/plan.ts';
import { endPractice, makeFakeRacers, practiceState, startPractice } from '../src/domain/practice.ts';
import { insertNewRacer } from '../src/domain/racers.ts';

async function openFileDb() {
  const dir = mkdtempSync(join(tmpdir(), 'dn-practice-'));
  const raw = new DatabaseSync(join(dir, 'race.sqlite'));
  for (const stmt of SQL_SCRIPTS.schema) raw.exec(stmt);
  return { dir, db: new SqliteDb(raw), settings: await Settings.load(new SqliteDb(raw)) };
}

const racers = async (db: TypedDb) => Number(await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo'));

test('practice adds checked-in pretend racers and a pretend timer, then puts everything back', async () => {
  const { dir, db } = await openFileDb();
  let settings = await Settings.load(db);
  try {
    await applyPlan(db, settings, { club: 'cub-scouts', event: 'Pack 7 Derby', lanes: 4, timer: 'this-computer',
      groups: ['Lions', 'Tigers', 'Wolves', 'Bears'], runsPerLane: 1, scoring: 'times', groupTrophies: 3, overallTrophies: 3 });
    await insertNewRacer(db, { firstname: 'Real', lastname: 'Racer', carnumber: 7, partition: 'Lions' }, () => {});

    const { racers: added } = await startPractice(db, settings, dir, () => 0.5);
    assert.equal(added, 15); // three groups of lanes + 1
    assert.equal(practiceState(settings), 'on');
    assert.equal(settings.boolean('simulated-timer'), true);
    assert.equal(Number(await db.value('SELECT COUNT(*) FROM RegistrationInfo WHERE passedinspection = 1')), 15);
    await assert.rejects(async () => await startPractice(db, settings, dir), /already on/);

    // Some racing happens
    await db.run('INSERT INTO RaceChart (classid, roundid, heat, lane, racerid, finishtime) VALUES (1, 1, 1, 1, 2, 2.5)');
    await settings.set('Heat', 1);

    await endPractice(db, settings, dir);
    // The race was put back: its settings as they are now
    settings = await Settings.load(db);
    assert.equal(practiceState(settings), 'done');
    assert.equal(await racers(db), 1);
    assert.equal(Number(await db.value('SELECT COUNT(*) FROM RaceChart')), 0);
    assert.equal(settings.boolean('simulated-timer'), false);
    assert.equal(settings.string('derbynext-event', ''), 'Pack 7 Derby');
    assert.equal(existsSync(join(dir, 'race.sqlite.before-practice.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('practice is refused once the race has results', async () => {
  const { dir, db, settings } = await openFileDb();
  try {
    await db.run('INSERT INTO RaceChart (classid, roundid, heat, lane, racerid, finishtime) VALUES (1, 1, 1, 1, 1, 2.5)');
    await assert.rejects(async () => await startPractice(db, settings, dir), /too late/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sample racers get group-numbered cars and unique names', async () => {
  const { dir, db, settings } = await openFileDb();
  try {
    const { racers: n } = await makeFakeRacers(db, settings, dir, { groups: ['A', 'B'], perGroup: 3, swing: 0, checkIn: false, photos: false });
    assert.equal(n, 6);
    const cars = (await db.all<{ carnumber: number }>('SELECT carnumber FROM RegistrationInfo ORDER BY carnumber')).map((r) => Number(r.carnumber));
    assert.deepEqual(cars, [101, 102, 103, 201, 202, 203]);
    assert.equal(Number(await db.value("SELECT COUNT(DISTINCT firstname || ' ' || lastname) FROM RegistrationInfo")), 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a deleted racer can be put back, with their round entry', async () => {
  const { keepDeletedRacer, restoreDeletedRacer } = await import('../src/domain/undo.ts');
  const { dir, db, settings } = await openFileDb();
  try {
    const id = await insertNewRacer(db, { firstname: 'Ava', lastname: 'Lopez', carnumber: 12, partition: 'Lions' }, () => {});
    const roster = Number(await db.value('SELECT COUNT(*) FROM Roster WHERE racerid = :id', { id }));
    await keepDeletedRacer(db, id);
    await db.run('DELETE FROM Roster WHERE racerid = :id', { id });
    await db.run('DELETE FROM RegistrationInfo WHERE racerid = :id', { id });
    assert.equal(await restoreDeletedRacer(db), 'Ava Lopez');
    assert.equal(Number(await db.value('SELECT carnumber FROM RegistrationInfo WHERE racerid = :id', { id })), 12);
    assert.equal(Number(await db.value('SELECT COUNT(*) FROM Roster WHERE racerid = :id', { id })), roster);
    assert.equal(await restoreDeletedRacer(db), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a finish-line token is good only for the finish line', async () => {
  const { purposeToken, validPurposeToken, validMobileCheckinToken } = await import('../src/session/mobile-checkin-token.ts');
  const { dir, settings } = await openFileDb();
  try {
    const tok = await purposeToken(settings, 'finish');
    assert.equal(await validPurposeToken(settings, 'finish', tok), true);
    assert.equal(await validPurposeToken(settings, 'signup', tok), false);
    assert.equal(await validMobileCheckinToken(settings, tok), false);
    assert.equal(await validPurposeToken(settings, 'finish', tok, Date.now() + 13 * 3600 * 1000), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('families see and change only their own racers, and only before check-in', async () => {
  const f = await import('../src/domain/families.ts');
  const { dir, db, settings } = await openFileDb();
  try {
    await applyPlan(db, settings, { club: 'cub-scouts', event: 'Derby', lanes: 4, timer: 'this-computer',
      groups: ['Lions', 'Tigers'], runsPerLane: 1, scoring: 'times', groupTrophies: 3, overallTrophies: 3 });
    const mom = f.newFamilyKey();
    const dad = f.newFamilyKey();
    assert.ok(f.isFamilyKey(mom));
    const ava = await f.addFamilyRacer(db, mom, { firstname: 'Ava', lastname: 'Lopez', group: 'Tigers', carname: 'Zoom' });
    await f.addFamilyRacer(db, dad, { firstname: 'Ben', lastname: 'Ng', group: 'Lions', carname: '' });
    assert.deepEqual((await f.familyRacers(db, mom)).map((r) => r.firstname), ['Ava']);
    assert.deepEqual((await f.familyRacers(db, dad)).map((r) => r.firstname), ['Ben']);
    await assert.rejects(async () => await f.addFamilyRacer(db, mom, { firstname: 'X', lastname: 'Y', group: 'Made Up', carname: '' }), /Choose one/);
    await assert.rejects(async () => await f.removeFamilyRacer(db, dad, ava), /isn’t one of yours/);
    await f.editFamilyRacer(db, mom, ava, { firstname: 'Ava', lastname: 'Lopez', group: 'Lions', carname: 'Zoom 2' });
    assert.equal((await f.familyRacers(db, mom))[0]!.group, 'Lions');
    assert.equal(Number(await db.value('SELECT COUNT(*) FROM Roster WHERE racerid = :ava', { ava })), 1);
    await db.run('UPDATE RegistrationInfo SET passedinspection = 1 WHERE racerid = :ava', { ava });
    await assert.rejects(async () => await f.editFamilyRacer(db, mom, ava, { firstname: 'A', lastname: 'L', group: 'Lions', carname: '' }), /checked in/);
    assert.equal(await f.signedUpCount(db), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a family follows only its own racer: next heat, then its own results', async () => {
  const f = await import('../src/domain/families.ts');
  const { dir, db, settings } = await openFileDb();
  try {
    await applyPlan(db, settings, { club: 'cub-scouts', event: 'Derby', lanes: 2, timer: 'this-computer',
      groups: ['Lions'], runsPerLane: 1, scoring: 'times', groupTrophies: 3, overallTrophies: 3 });
    const ava = await insertNewRacer(db, { firstname: 'Ava', lastname: 'L', partition: 'Lions' }, () => {});
    const ben = await insertNewRacer(db, { firstname: 'Ben', lastname: 'N', partition: 'Lions' }, () => {});
    const roundid = Number(await db.value('SELECT roundid FROM Rounds'));
    await db.run(`INSERT INTO RaceChart (classid, roundid, heat, lane, racerid) VALUES
      (1, :r, 1, 1, :ava), (1, :r, 1, 2, :ben), (1, :r, 2, 1, :ben), (1, :r, 2, 2, :ava)`, { r: roundid, ava, ben });
    await settings.set('RoundID', roundid);
    await settings.set('Heat', 1);
    let follow = await f.followRacer(db, ava);
    assert.deepEqual([follow.next?.heat, follow.next?.lane, follow.next?.now, follow.heatsLeft], [1, 1, true, 2]);
    await db.run("UPDATE RaceChart SET finishtime = 3.1, finishplace = 2, completed = 'x' WHERE heat = 1 AND racerid = :ava", { ava });
    await settings.set('Heat', 2);
    follow = await f.followRacer(db, ava);
    assert.deepEqual(follow.results.map((x) => [x.heat, x.time, x.place]), [[1, 3.1, 2]]);
    assert.equal(follow.next?.heat, 2);
    const family = (await f.familyForRacer(db, ava))!;
    assert.equal(await f.familyForRacer(db, ava), family);
    assert.deepEqual((await f.familyRacers(db, family)).map((r) => r.firstname), ['Ava']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a DerbyNet race missing its made-when-needed tables gets them when it opens', async () => {
  const { openDatabase } = await import('../src/db.ts');
  const { dir, db } = await openFileDb();
  try {
    for (const t of ['Kiosks', 'Playlist', 'MessageQueue', 'SceneKiosk', 'Scenes']) await db.exec(`DROP TABLE IF EXISTS ${t}`);
    const reopened = await openDatabase(join(dir, 'race.sqlite'));
    const names = (reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ['Kiosks', 'Playlist', 'MessageQueue', 'SceneKiosk', 'Scenes']) assert.ok(names.includes(t), t);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
