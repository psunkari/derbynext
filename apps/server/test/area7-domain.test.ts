import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Settings } from '../src/db/settings.ts';
import { schemaDb } from './test-db.ts';
import { SqliteDb, TypedDb } from '../src/db/typed-db.ts';
import { addSpeedAwards, awardsForPresentation, type SpeedAward } from '../src/domain/awards.ts';
import { HistoryActionFormatter, HistoryOutput } from '../src/domain/derbynet-history.ts';
import { Photos, RENDER_CROPPED, RENDER_ORIGINAL } from '../src/domain/photos.ts';
import { setPreferences } from '../src/domain/preferences.ts';
import { insertNewRacer } from '../src/domain/racers.ts';
import { buildSnapshot } from '../src/routes/snapshot.ts';
import { restoreSnapshot } from '../src/routes/snapshot-put.ts';

async function openTestDb(): Promise<{ db: TypedDb; settings: Settings }> {
  return await schemaDb();
}

test('preferences.ts handles SIMPLE, AGGREGATE, SEGMENT, AWARD, and settings', async () => {
  const { db } = await openTestDb();
  let settings = await Settings.load(db);
  const prefs = [
    '# Sample preferences',
    'use-subgroups',
    'n-lanes = 4',
    'GROUP = Tigers',
    '  SIMPLE SUBGROUP = Tiger Cubs',
    '  SIMPLE OTHER = Tiger Other',
    '  AWARD = Best Tiger',
    '  NTROPHIES = 2',
    'ENDGROUP',
    'SIMPLE GROUP = Wolves',
    'AGGREGATE = All Cubs',
    '  CONSTITUENT GROUP = Tigers',
    '  CONSTITUENT GROUP = Wolves',
    'ENDAGGREGATE',
  ].join('\n');

  const res = await setPreferences(db, prefs);
  assert.deepEqual(res, { ok: true });
  // Settings are a snapshot: see what setPreferences wrote
  settings = await Settings.load(db);
  assert.equal(settings.boolean('use-subgroups'), true);
  assert.equal(settings.laneCount(), 4);

  const classes = await db.all<{ classid: number; class: string; ntrophies: number; constituents: string }>(
    'SELECT classid, class, ntrophies, constituents FROM Classes ORDER BY classid',
  );
  assert.equal(classes.length, 3);
  assert.equal(classes[0].class, 'Tigers');
  assert.equal(classes[0].ntrophies, 2);
  assert.equal(classes[1].class, 'Wolves');
  assert.equal(classes[2].class, 'All Cubs');
  assert.equal(classes[2].constituents, `${classes[0].classid},${classes[1].classid}`);

  const ranks = await db.all<{ rank: string }>('SELECT rank FROM Ranks ORDER BY rankid');
  assert.deepEqual(ranks.map((r) => r.rank), ['Tiger Cubs', 'Tiger Other', 'Wolves']);

  const awards = await db.all<{ awardname: string }>('SELECT awardname FROM Awards');
  assert.deepEqual(awards.map((a) => a.awardname), ['Best Tiger']);
});

test('preferences.ts handles SEGMENT with sortorder and rejects duplicate segment', async () => {
  const { db } = await openTestDb();
  const okRes = await setPreferences(db, 'SEGMENT 1 = Lions\nSEGMENT 2 = Bears\n');
  assert.deepEqual(okRes, { ok: true });
  const parts = await db.all<{ name: string; sortorder: number }>('SELECT name, sortorder FROM Partitions ORDER BY sortorder');
  assert.deepEqual(parts.map((p) => [p.name, p.sortorder]), [['Lions', 1], ['Bears', 2]]);

  const dupRes = await setPreferences(db, 'SEGMENT = Lions\n');
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.equal(dupRes.code, 'division-exists');
});

test('the DerbyNet history reader formats actions and tracks the model', () => {
  const out = new HistoryOutput(true);
  const fmt = new HistoryActionFormatter(out);

  const run = (obj: Record<string, unknown>): string => {
    fmt.setAction(JSON.stringify(obj));
    return fmt.process();
  };

  assert.equal(run({ action: 'class.*create', classid: 1, class: 'Tigers' }), '');
  assert.equal(run({ action: 'rank.*create', rankid: 1, rank: 'Cubs', classid: 1 }), '');
  assert.equal(run({
    action: 'racer.*create',
    racerid: 1,
    firstname: 'Ada',
    lastname: 'Lovelace',
    carnumber: 101,
    classid: 1,
    rankid: 1,
  }), '');
  assert.equal(run({ action: 'round.*create', roundid: 1, classid: 1, round: 1 }), '');

  const passMsg = run({ action: 'racer.pass', racer: 1, value: 1 });
  assert.match(passMsg, /Check in\s+<b>Ada Lovelace<\/b>, 101, Cubs/);

  assert.equal(run({ action: 'heat.*advance', roundid: 1, heat: 2 }), '');
  const finishMsg = run({ action: 'timer-message', message: 'FINISHED', lane1: '3.123', lane2: '3.456' });
  assert.equal(finishMsg, 'Heat finished: lane1: 3.123s lane2: 3.456s');
  assert.equal(fmt.currentHeatString(), 'Tigers, heat 2');

  const settingsMsg = run({ action: 'settings.write', 'n-lanes': '4' });
  assert.match(settingsMsg, /<b>n-lanes<\/b>: "4"/);
  assert.match(run({ action: 'settings.write', ballot_password: 'secret' }), /ballot_password<\/b>: \(hidden\)/);

  // Renames and racer edits reach the model, so later lines use the new names
  assert.equal(run({ action: 'class.edit', classid: 1, name: 'Wolves' }), 'Rename group Tigers to Wolves');
  assert.equal(run({ action: 'rank.edit', rankid: 1, name: 'Pups' }), 'Rename subgroup Cubs to Pups');
  run({ action: 'racer.edit', racer: 1, firstname: 'Augusta' });
  assert.match(run({ action: 'racer.pass', racer: 1, value: 1 }), /<b>Augusta Lovelace<\/b>, 101, Pups/);
  assert.equal(fmt.currentHeatString(), '');
});

test('race events are written in plain words and read newest first', async () => {
  const { heatName, logEvent, racerName, recentEvents } = await import('../src/domain/race-events.ts');
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE Classes (classid INTEGER PRIMARY KEY, class TEXT);'
    + 'CREATE TABLE Rounds (roundid INTEGER PRIMARY KEY, classid INTEGER, round INTEGER);'
    + 'CREATE TABLE RegistrationInfo (racerid INTEGER PRIMARY KEY, firstname TEXT, lastname TEXT, carnumber INTEGER, classid INTEGER);'
    + "INSERT INTO Classes VALUES (1, 'Lions'); INSERT INTO Rounds VALUES (7, 1, 1), (8, 1, 2);"
    + "INSERT INTO RegistrationInfo VALUES (3, 'Ann', 'Lee', 104, 1);");
  const db = new SqliteDb(raw);
  assert.equal((await recentEvents(db, 5)).length, 0);
  assert.equal(await heatName(db, 7, 3), 'Lions, heat 3');
  assert.equal(await heatName(db, 8, null), 'Lions, round 2');
  assert.equal(await racerName(db, 3), 'Ann Lee (#104, Lions)');
  await logEvent(db, 'Checked in Ann Lee (#104, Lions)');
  await logEvent(db, 'Heat started', await heatName(db, 7, 1));
  assert.deepEqual((await recentEvents(db, 5)).map((e) => [e.heat, e.text]), [
    ['Lions, heat 1', 'Heat started'],
    ['', 'Checked in Ann Lee (#104, Lions)'],
  ]);
});

test('awards.ts computes speed awards and respects one-trophy-per', async () => {
  const { db, settings } = await openTestDb();
  await settings.set('n-pack-trophies', 2);
  await settings.set('n-den-trophies', 2);
  await settings.set('n-rank-trophies', 0);

  const tigersId = (await db.value<number>("INSERT INTO Classes(class, sortorder) VALUES('Tigers', 1) RETURNING classid"))!;
  const rankId = (await db.value<number>('INSERT INTO Ranks(rank, classid, sortorder) VALUES(:rank, :classid, 1) RETURNING rankid', {
    rank: 'Tigers',
    classid: tigersId,
  }))!;
  const partId = (await db.value<number>('INSERT INTO Partitions(name, rankid, sortorder) VALUES(:name, :rankid, 1) RETURNING partitionid', {
    name: 'Tigers',
    rankid: rankId,
  }))!;

  const r1 = await insertNewRacer(db, { firstname: 'Alice', lastname: 'Fast', carnumber: 101, partitionid: partId }, () => {});
  const r2 = await insertNewRacer(db, { firstname: 'Bob', lastname: 'Mid', carnumber: 102, partitionid: partId }, () => {});
  const r3 = await insertNewRacer(db, { firstname: 'Carol', lastname: 'Slow', carnumber: 103, partitionid: partId }, () => {});
  await db.exec('UPDATE RegistrationInfo SET passedinspection = 1');

  const roundId = (await db.value<number>('INSERT INTO Rounds(classid, round, phase, charttype) VALUES(:c, 1, 0, 0) RETURNING roundid', {
    c: tigersId,
  }))!;
  for (const r of [r1, r2, r3]) {
    await db.run('INSERT INTO Roster(roundid, classid, racerid) VALUES(:roundid, :classid, :racerid)', {
      roundid: roundId,
      classid: tigersId,
      racerid: r,
    });
  }
  const results: [number, number, number][] = [[1, r1, 2.5], [2, r2, 3.0], [3, r3, 3.5]];
  for (const [lane, racerid, finishtime] of results) {
    await db.run(
      'INSERT INTO RaceChart(roundid, heat, lane, racerid, finishtime, finishplace, completed)'
      + " VALUES(:roundid, 1, :lane, :racerid, :finishtime, :lane, '2026-01-01 00:00:00')",
      { roundid: roundId, lane, racerid, finishtime },
    );
  }

  await settings.set('one-trophy-per', 0);
  const withoutLimit: SpeedAward[] = [];
  await addSpeedAwards(db, withoutLimit);
  // 2 pack trophies (r1, r2) + 2 den trophies (r1, r2)
  assert.deepEqual(withoutLimit.map((a) => [a.awardkey, a.racerid]), [
    ['speed-1', r1],
    ['speed-2', r2],
    [`speed-1-${tigersId}`, r1],
    [`speed-2-${tigersId}`, r2],
  ]);

  await settings.set('one-trophy-per', 1);
  const withLimit: SpeedAward[] = [];
  await addSpeedAwards(db, withLimit);
  // r1 and r2 already won pack trophies, so den trophy goes to r3
  assert.deepEqual(withLimit.map((a) => [a.awardkey, a.racerid]), [
    ['speed-1', r1],
    ['speed-2', r2],
    [`speed-1-${tigersId}`, r3],
  ]);

  const pres = await awardsForPresentation(db);
  assert.equal(pres.supergroupAwards, 2);
  assert.equal(pres.perClass.get(String(tigersId)), 1);
});

test('photos.ts resolves repositories, renders, URLs, and migrates show-racer-photos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'derbynext-photos-'));
  try {
    const headDir = join(dir, 'head');
    const croppedDir = join(headDir, '0-cropped');
    mkdirSync(croppedDir, { recursive: true });
    writeFileSync(join(headDir, 'racer1.jpg'), 'orig');
    writeFileSync(join(croppedDir, 'racer1.jpg'), 'crop');

    const { db, settings } = await openTestDb();
    await db.run("DELETE FROM RaceInfo WHERE itemkey = 'photos-on-now-racing'");
    await settings.set('photo-directory', headDir);
    await settings.set('show-racer-photos', 1);

    const photos = await Photos.load(db, dir);
    assert.equal(photos.head().status(), 'ok');
    assert.equal(await photos.photosOnNowRacing(), 'head');
    assert.equal((await Settings.load(db)).get('show-racer-photos'), undefined);

    const origRender = photos.head().lookup(RENDER_ORIGINAL)!;
    const cropRender = photos.head().lookup(RENDER_CROPPED)!;
    const thumbRender = photos.head().lookup('200x200')!;
    assert.equal(photos.head().recognizedPath(join(headDir, 'racer1.jpg')), true);
    assert.equal(origRender.findOrMakeImageFile('racer1.jpg'), join(headDir, 'racer1.jpg'));
    assert.match(cropRender.renderUrl('racer1.jpg'), /^photo\/head\/file\/cropped\/racer1\.jpg\/\d+$/);
    assert.deepEqual(thumbRender.findImageFile('racer1.jpg'), { unscaled: join(croppedDir, 'racer1.jpg') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot.ts and snapshot-put.ts round-trip database state', async () => {
  const src = await openTestDb();
  await src.settings.set('lane_count', 4);
  const partId = (await src.db.value<number>("INSERT INTO Partitions(name, sortorder) VALUES('Lions', 1) RETURNING partitionid"))!;
  const rankId = (await src.db.value<number>("INSERT INTO Ranks(rank, classid, sortorder) VALUES('Lions', 1, 1) RETURNING rankid"))!;
  await src.db.run("INSERT INTO Classes(class, sortorder) VALUES('Lions', 1)");
  await src.db.run('UPDATE Partitions SET rankid = :rankId WHERE partitionid = :partId', { rankId, partId });
  await insertNewRacer(src.db, { firstname: 'Grace', lastname: 'Hopper', carnumber: 201, partitionid: partId }, () => {});

  const snapshotJson = await buildSnapshot(src.db, process.cwd(), false, false);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<snapshot><![CDATA[\n${snapshotJson}]]></snapshot>\n`;

  const dst = await openTestDb();
  // DerbyNet's XML-wrapped snapshots restore too
  const restored = await restoreSnapshot(dst.db, process.cwd(), xml);
  assert.equal(restored.ok, true);
  assert.ok(restored.tables.some((t) => t.table === 'RegistrationInfo' && t['rows-received'] === 1));

  const racers = await dst.db.all<{ firstname: string; lastname: string; carnumber: number }>(
    'SELECT firstname, lastname, carnumber FROM RegistrationInfo',
  );
  assert.deepEqual(racers.map((r) => [r.firstname, r.lastname, r.carnumber]), [['Grace', 'Hopper', 201]]);
  assert.equal((await Settings.load(dst.db)).laneCount(), 4);
});
