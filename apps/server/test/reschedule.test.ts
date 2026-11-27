import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Settings } from '../src/db/settings.ts';
import { schemaDb } from './test-db.ts';
import { TypedDb } from '../src/db/typed-db.ts';
import { createClass } from '../src/domain/groups.ts';
import { findOrCreatePartition, insertNewRacer } from '../src/domain/racers.ts';
import {
  injectInWorker,
  nRunsPerLane,
  ScheduleAdjuster,
  updateRaceChart,
} from '../src/domain/reschedule.ts';
import { assignMasterHeats, scheduleOneRound } from '../src/domain/schedule.ts';
import { jsonPretty } from '../src/http/derbynet-json.ts';

async function openTestDb(): Promise<{ db: TypedDb; settings: Settings }> {
  return await schemaDb();
}

async function seedRacers(db: TypedDb, count: number, className = 'Lions'): Promise<{
  classid: number;
  roundid: number;
  racerids: number[];
}> {
  const classid = await createClass(db, className, true);
  const roundid = (await db.value<number>('SELECT roundid FROM Rounds WHERE classid = :classid AND round = 1', { classid }))!;
  const partitionid = await findOrCreatePartition(db, 'Default');
  const rankid = (await db.value<number>('SELECT rankid FROM Partitions WHERE partitionid = :partitionid', { partitionid }))!;
  const racerids: number[] = [];
  for (let i = 1; i <= count; ++i) {
    const racerid = await insertNewRacer(
      db,
      {
        firstname: `Racer`,
        lastname: `${i}`,
        carnumber: 100 + i,
        classid,
        rankid,
        partitionid,
      },
      () => {},
    );
    await db.run('UPDATE RegistrationInfo SET passedinspection = 1 WHERE racerid = :racerid', { racerid });
    racerids.push(racerid);
  }
  return { classid, roundid, racerids };
}

test('ScheduleAdjuster removeDeparted turns departed racers in unraced heats into byes', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 3);
    const { roundid, racerids } = await seedRacers(db, 4);
    const out = { set() {}, failure() {} };
    assert.equal(await scheduleOneRound(db, settings, roundid, 3, 1, out), true);
    assert.equal(await nRunsPerLane(db, roundid), 1);

    // Mark heat 1 as already raced
    await db.run('UPDATE RaceChart SET finishtime = 3.123 WHERE roundid = :roundid AND heat = 1', { roundid });

    // Un-inspect racer 4 so they are "departed"
    await db.run('UPDATE RegistrationInfo SET passedinspection = 0 WHERE racerid = :racerid', { racerid: racerids[3] });

    const adj = await ScheduleAdjuster.load(db, settings, roundid, true, (await nRunsPerLane(db, roundid))!);
    await adj.removeDeparted();

    assert.equal(adj.raceChart[0], null); // heat 1 was raced
    assert.equal(adj.hasByes, true);
    for (let h = 1; h < adj.raceChart.length; ++h) {
      const heat = adj.raceChart[h]!;
      assert.equal(heat.includes(racerids[3]), false);
    }
  } finally {
  }
});

test('ScheduleAdjuster squeezeOutByes preserves PHP heat-index-0 parity and squeezes heat >= 1', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 2);
    const { classid, roundid, racerids } = await seedRacers(db, 4);

    // Case A: Heat 0 (index 0) has a bye in lane 0, Heat 1 has racer 1 in lane 0 and null in lane 1.
    // Because the only available bye for lane 0 is at heat index 0, PHP treats relos[0] === 0 as "none"
    // and refuses to squeeze out Heat 1.
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 1, 2, :r2, :classid)', {
      roundid,
      r2: racerids[1],
      classid,
    });
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 2, 1, :r1, :classid)', {
      roundid,
      r1: racerids[0],
      classid,
    });

    const adjA = await ScheduleAdjuster.load(db, settings, roundid, false, 1);
    let racingOffCalls = 0;
    await adjA.squeezeOutByes(async () => {
      ++racingOffCalls;
    });
    // Heat 1 was NOT squeezed because heat index 0 is treated as "no relocation"
    assert.equal(adjA.nheats, 2);
    assert.equal(racingOffCalls, 0);

    // Case B: Byes are in heat index 1 and 2 (>= 1), so heat index 3 can be squeezed into them.
    await db.run('DELETE FROM RaceChart WHERE roundid = :roundid', { roundid });
    await settings.set('RoundID', roundid);
    // Heat 1 (index 0): [r1, r2] (already raced)
    // Heat 2 (index 1): [null, r3] (bye in lane 0 at index 1)
    // Heat 3 (index 2): [r2, null] (bye in lane 1 at index 2)
    // Heat 4 (index 3): [r4, r1] (r4 -> index 1 lane 0, r1 -> index 2 lane 1)
    await db.run(
      'INSERT INTO RaceChart(roundid, heat, lane, racerid, classid, finishtime) VALUES(:roundid, 1, 1, :r1, :classid, 3.0)',
      { roundid, r1: racerids[0], classid },
    );
    await db.run(
      'INSERT INTO RaceChart(roundid, heat, lane, racerid, classid, finishtime) VALUES(:roundid, 1, 2, :r2, :classid, 3.1)',
      { roundid, r2: racerids[1], classid },
    );
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 2, 2, :r3, :classid)', {
      roundid,
      r3: racerids[2],
      classid,
    });
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 3, 1, :r2, :classid)', {
      roundid,
      r2: racerids[1],
      classid,
    });
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 4, 1, :r4, :classid)', {
      roundid,
      r4: racerids[3],
      classid,
    });
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 4, 2, :r1, :classid)', {
      roundid,
      r1: racerids[0],
      classid,
    });

    const adjB = await ScheduleAdjuster.load(db, settings, roundid, false, 1);
    await adjB.squeezeOutByes(async () => {
      ++racingOffCalls;
    });
    assert.equal(adjB.nheats, 3);
    assert.deepEqual(adjB.raceChart[1], [racerids[3], racerids[2]]);
    assert.deepEqual(adjB.raceChart[2], [racerids[1], racerids[0]]);
    assert.equal(racingOffCalls, 1);
  } finally {
  }
});

test('ScheduleAdjuster injectNewRacer + JsonFloat score serialization + injectInWorker', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 3);
    const { classid, roundid } = await seedRacers(db, 3);
    const out = { set() {}, failure() {} };
    assert.equal(await scheduleOneRound(db, settings, roundid, 3, 1, out), true);

    // Add a 4th racer to Roster who is not yet in RaceChart
    const partitionid = await findOrCreatePartition(db, 'Default');
    const rankid = (await db.value<number>('SELECT rankid FROM Partitions WHERE partitionid = :partitionid', { partitionid }))!;
    const newRacerId = await insertNewRacer(
      db,
      {
        firstname: 'Late',
        lastname: 'Entry',
        carnumber: 104,
        classid,
        rankid,
        partitionid,
      },
      () => {},
    );
    await db.run('UPDATE RegistrationInfo SET passedinspection = 1 WHERE racerid = :racerid', { racerid: newRacerId });

    const adj = await ScheduleAdjuster.load(db, settings, roundid, true, (await nRunsPerLane(db, roundid))!);
    const result = await injectInWorker(adj, [newRacerId], null, Math.floor(Date.now() / 1000));
    assert.deepEqual(result.attempted, [newRacerId]);

    const updated = result.adjuster;
    assert.ok(updated.updatedRaceChart() !== null);
    assert.ok(updated.bestProposal !== null);
    assert.ok(updated.bestProposal!.score !== null);

    // Verify JsonFloat / wire format in toJson()
    const json = jsonPretty(updated.toJson());
    const parsed = JSON.parse(json) as {
      roundid: number;
      best_proposal: { score: number };
      times: Record<string, unknown>;
    };
    assert.equal(parsed.roundid, roundid);
    assert.equal(typeof parsed.best_proposal.score, 'number');
    assert.equal(typeof parsed.times, 'object');
    assert.equal(Array.isArray(parsed.times), false);

    // Every lane in the updated chart should contain newRacerId once
    const chart = updated.updatedRaceChart()!;
    for (let lane = 0; lane < 3; ++lane) {
      const countInLane = chart.filter((h) => h !== null && h[lane] === newRacerId).length;
      assert.equal(countInLane, 1);
    }
  } finally {
  }
});

test('ScheduleAdjuster renumberingMap + updateRaceChart renumbers raced heats and writes unraced heats', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 2);
    const { classid, roundid, racerids } = await seedRacers(db, 4);

    // Heat 1: [r1, null] (unraced, index 0)
    // Heat 2: [r2, r3] (RACED, index 1)
    // Heat 3: [null, r4] (unraced bye in lane 0 at index 2)
    // Heat 4: [r1, null] (unraced, wait: r1 in heat 0; let's use r4 in lane 0? No, r4 is in heat 3 lane 1)
    // Let's make:
    // Heat 1: [r1, r2] (unraced)
    // Heat 2: [null, r3] (unraced, bye in lane 0 at index 1)
    // Heat 3: [r3, r4] (RACED, index 2)
    // Heat 4: [r4, null] (unraced, r4 in lane 0 -> can squeeze into heat index 1!)
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 1, 1, :r1, :classid)', {
      roundid,
      r1: racerids[0],
      classid,
    });
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 1, 2, :r2, :classid)', {
      roundid,
      r2: racerids[1],
      classid,
    });
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 2, 2, :r3, :classid)', {
      roundid,
      r3: racerids[2],
      classid,
    });
    await db.run(
      'INSERT INTO RaceChart(roundid, heat, lane, racerid, classid, finishtime) VALUES(:roundid, 3, 1, :r3, :classid, 3.1)',
      { roundid, r3: racerids[2], classid },
    );
    await db.run(
      'INSERT INTO RaceChart(roundid, heat, lane, racerid, classid, finishtime) VALUES(:roundid, 3, 2, :r4, :classid, 3.2)',
      { roundid, r4: racerids[3], classid },
    );
    await db.run('INSERT INTO RaceChart(roundid, heat, lane, racerid, classid) VALUES(:roundid, 4, 1, :r4, :classid)', {
      roundid,
      r4: racerids[3],
      classid,
    });

    const adj = await ScheduleAdjuster.load(db, settings, roundid, false, 1);
    // Manually test splicing out an earlier unraced heat (heat index 0) so raced heat 3 becomes heat 2
    adj.raceChart.splice(0, 1);
    adj.heatNumbers.splice(0, 1);
    adj._chartModified = true;
    --adj.nheats!;
    --adj.nheatsUnraced;

    const map = adj.renumberingMap();
    // Index 2 (heat #2) should come from old heat #3
    assert.equal(map[2], 3);

    await updateRaceChart(db, roundid, adj.updatedRaceChart()!, map);
    const racedRows = await db.all<{ heat: number; lane: number; racerid: number; finishtime: number }>(
      'SELECT heat, lane, racerid, finishtime FROM RaceChart WHERE roundid = :roundid AND finishtime IS NOT NULL ORDER BY lane',
      { roundid },
    );
    assert.equal(racedRows.length, 2);
    assert.equal(racedRows[0]!.heat, 2);
    assert.equal(racedRows[1]!.heat, 2);
  } finally {
  }
});

test('assignMasterHeats interleaves unraced heats across classes after raced masterheats', async () => {
  const { db, settings } = await openTestDb();
  try {
    await settings.set('lane_count', 2);
    const c1 = await seedRacers(db, 2, 'Lions');
    const c2 = await seedRacers(db, 4, 'Tigers');
    const out = { set() {}, failure() {} };
    assert.equal(await scheduleOneRound(db, settings, c1.roundid, 2, 1, out), true);
    assert.equal(await scheduleOneRound(db, settings, c2.roundid, 2, 1, out), true);

    // Mark Lions heat 1 as already raced with masterheat = 5
    await db.run('UPDATE RaceChart SET finishtime = 2.5, masterheat = 5 WHERE roundid = :roundid AND heat = 1', {
      roundid: c1.roundid,
    });

    await assignMasterHeats(db);

    const unraced = await db.all<{ roundid: number; heat: number; masterheat: number }>(
      'SELECT DISTINCT roundid, heat, masterheat FROM RaceChart WHERE finishtime IS NULL ORDER BY masterheat',
    );
    // Lions has 1 unraced heat (heat 2), Tigers has 4 unraced heats (heats 1..4).
    // Starting masterheat is 6 (1 + 5).
    assert.equal(unraced.length, 5);
    assert.equal(unraced[0]!.masterheat, 6);
    assert.equal(unraced[4]!.masterheat, 10);
  } finally {
  }
});
