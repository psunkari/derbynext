// The race plan: club presets, saving a plan, and the time estimate.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schemaDb } from './test-db.ts';
import { applyPlan, DEFAULT_HEAT_SECONDS, estimate, readPlan } from '../src/domain/plan.ts';
import type { Plan } from '../src/domain/plan.ts';
import { insertNewRacer } from '../src/domain/racers.ts';

async function openTestDb() {
  return await schemaDb();
}

const cubScouts: Plan = {
  club: 'cub-scouts', event: 'Pack 12 Pinewood Derby', lanes: 4, timer: 'this-computer',
  groups: ['Lions', 'Tigers', 'Wolves'], runsPerLane: 1, scoring: 'times', groupTrophies: 3, overallTrophies: 2,
};

test('a new race starts from the Cub Scouts preset, not yet planned', async () => {
  const { db, settings } = await openTestDb();
  const plan = await readPlan(db, settings);
  assert.equal(plan.done, false);
  assert.equal(plan.club, 'cub-scouts');
  assert.equal(plan.event, 'Pinewood Derby');
  assert.deepEqual(plan.groups, ['Lions', 'Tigers', 'Wolves', 'Bears', 'Webelos', 'Arrow of Light']);
});

test('saving a plan writes the settings and makes the groups in racing order', async () => {
  const { db, settings } = await openTestDb();
  const changes = await applyPlan(db, settings, cubScouts);
  assert.deepEqual(changes.added, ['Lions', 'Tigers', 'Wolves']);
  const plan = await readPlan(db, settings);
  assert.equal(plan.done, true);
  assert.equal(plan.event, 'Pack 12 Pinewood Derby');
  assert.deepEqual(plan.groups, ['Lions', 'Tigers', 'Wolves']);
  assert.equal(settings.integer('lane_count', 0), 4);
  assert.equal(settings.boolean('local-timer'), true);
  assert.equal(settings.string('partition-label', ''), 'Den');
  assert.equal(settings.string('supergroup-label', ''), 'Pack');
  assert.equal(settings.integer('n-pack-trophies', 0), 2);
  const classes = (await db.all<{ class: string }>('SELECT class FROM Classes ORDER BY sortorder')).map((c) => c.class);
  assert.deepEqual(classes, ['Lions', 'Tigers', 'Wolves']);
  const rounds = await db.value<number>('SELECT COUNT(*) FROM Rounds');
  assert.equal(rounds, 3);
});

test('a group with racers stays even when the plan drops it; empty ones go', async () => {
  const { db, settings } = await openTestDb();
  await applyPlan(db, settings, cubScouts);
  await insertNewRacer(db, { firstname: 'Ava', lastname: 'Lopez', carnumber: 101, partition: 'Tigers' }, () => {});
  const changes = await applyPlan(db, settings, { ...cubScouts, club: 'awana', groups: ['Sparks', 'Lions'] });
  assert.deepEqual(changes.added, ['Sparks']);
  assert.deepEqual(changes.removed, ['Wolves']);
  assert.deepEqual(changes.kept, ['Tigers']);
  assert.deepEqual((await readPlan(db, settings)).groups, ['Sparks', 'Lions', 'Tigers']);
  assert.equal(await db.value<number>("SELECT COUNT(*) FROM Classes WHERE class = 'Wolves'"), 0);
  assert.equal(await db.value<number>('SELECT COUNT(*) FROM Rounds WHERE classid NOT IN (SELECT classid FROM Classes)'), 0);
  assert.equal(settings.string('partition-label', ''), 'Club');
});

test('the estimate counts a heat per car per run, and a full lane set for small groups', async () => {
  const { db, settings } = await openTestDb();
  await applyPlan(db, settings, { ...cubScouts, runsPerLane: 2 });
  for (let i = 0; i < 6; ++i) await insertNewRacer(db, { firstname: `L${i}`, lastname: 'X', carnumber: 100 + i, partition: 'Lions' }, () => {});
  await insertNewRacer(db, { firstname: 'T', lastname: 'X', carnumber: 200, partition: 'Tigers' }, () => {});
  const e = await estimate(db, settings);
  assert.deepEqual(e.groups.map((g) => [g.name, g.racers, g.heats]), [['Lions', 6, 12], ['Tigers', 1, 8], ['Wolves', 0, 0]]);
  assert.equal(e.heats, 20);
  assert.equal(e.heatSeconds, DEFAULT_HEAT_SECONDS);
  assert.equal(e.measured, false);
  assert.equal(e.minutes, Math.ceil((20 * DEFAULT_HEAT_SECONDS) / 60));
});

test('the checklist lights up one step at a time', async () => {
  const { checklist } = await import('../src/domain/checklist.ts');
  const { db, settings } = await openTestDb();
  const states = async () => (await checklist(db, settings)).map((s) => `${s.id}:${s.state}`).join(' ');
  assert.equal(await states(), 'plan:now racers:later practice:later race:later awards:later share:later');
  await applyPlan(db, settings, cubScouts);
  assert.equal(await states(), 'plan:done racers:now practice:later race:later awards:later share:later');
  await insertNewRacer(db, { firstname: 'Ava', lastname: 'Lopez', carnumber: 101, partition: 'Tigers' }, () => {});
  await db.run('UPDATE RegistrationInfo SET passedinspection = 1');
  assert.equal(await states(), 'plan:done racers:done practice:later race:now awards:later share:later');
  await settings.set('derbynext-practice', 'on');
  assert.equal((await checklist(db, settings)).find((s) => s.id === 'practice')?.state, 'now');
});

test('no timer means points scoring', async () => {
  const { db, settings } = await openTestDb();
  await applyPlan(db, settings, { ...cubScouts, timer: 'none', scoring: 'times' });
  assert.equal(settings.boolean('use-points'), true);
  assert.equal(settings.boolean('local-timer'), false);
});

test('a screen is added by the code it shows: Main first, then Screen 2', async () => {
  const { pairingCode, pairKiosk } = await import('../src/domain/kiosks.ts');
  const { db, settings } = await openTestDb();
  const now = Math.floor(Date.now() / 1000);
  for (const a of ['tv1', 'tv2']) {
    await db.run("INSERT INTO Kiosks(address, page, last_contact) VALUES(:a, 'kiosks/identify.kiosk', :now)", { a, now });
  }
  assert.match(pairingCode('tv1'), /^[A-HJ-NP-Z]{4}$/);
  assert.notEqual(pairingCode('tv1'), pairingCode('tv2'));
  const first = await pairKiosk(db, settings, pairingCode('tv1').toLowerCase());
  assert.deepEqual(first, { ok: true, address: 'tv1', name: 'Main' });
  assert.equal(await db.value("SELECT page FROM Kiosks WHERE address = 'tv1'"), 'kiosks/welcome.kiosk');
  await db.run("UPDATE Kiosks SET page = 'kiosks/now-racing.kiosk' WHERE address = 'tv1'");
  const second = await pairKiosk(db, settings, pairingCode('tv2'));
  assert.equal(second.ok && second.name, 'Screen 2');
  assert.equal(await db.value("SELECT page FROM Kiosks WHERE address = 'tv2'"), 'kiosks/now-racing.kiosk');
  assert.equal((await pairKiosk(db, settings, 'ZZZZ')).ok, pairingCode('tv1') === 'ZZZZ' || pairingCode('tv2') === 'ZZZZ');
});

test('the plan makes the design awards it lists, and keeps ones with a winner', async () => {
  const { db, settings } = await openTestDb();
  await applyPlan(db, settings, { ...cubScouts, designAwards: ['Best in Show', 'Most Creative'] });
  assert.deepEqual((await readPlan(db, settings)).designAwards, ['Best in Show', 'Most Creative']);
  await db.run("UPDATE Awards SET racerid = 7 WHERE awardname = 'Most Creative'");
  await db.run("INSERT INTO Awards (awardname, awardtypeid, classid, rankid, racerid, sort) VALUES ('Spirit of Scouting', 1, 0, 0, 0, 9)");
  await applyPlan(db, settings, { ...cubScouts, designAwards: ['Funniest Car'] });
  const names = (await db.all<{ awardname: string }>('SELECT awardname FROM Awards ORDER BY awardname')).map((a) => a.awardname);
  assert.deepEqual(names, ['Funniest Car', 'Most Creative', 'Spirit of Scouting']);
  await applyPlan(db, settings, cubScouts); // no list: awards as they are
  assert.equal(Number(await db.value('SELECT COUNT(*) FROM Awards')), 3);
});
