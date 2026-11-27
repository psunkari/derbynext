// Groups and subgroups (classes and ranks) on the Groups page: adding,
// renaming, reordering and removing them; and removing (and putting back) a
// racer.

import { racerName } from '../domain/race-events.ts';
import { action, field, refuse } from '../calls/define.ts';
import { keepDeletedRacer, restoreDeletedRacer } from '../domain/undo.ts';
import { currentSchema } from '../db/schema.ts';
import {
  createAggregateClass,
  createClass,
  deleteClass,
  deleteRank,
  groupFormationRule,
  jsonAllClasses,
  recordActionPartitionStructure,
  reorderPartitions,
  updateNtrophies,
} from '../domain/groups.ts';
import { findOrCreateRank, recordAction, substrBytes, toIntOrZero, trimWhitespace } from '../domain/racers.ts';
import { classesAndRanks } from '../domain/standings.ts';
import { Permission } from '../session/permissions.ts';

function columnName(s: string): string {
  return substrBytes(trimWhitespace(s), 75);
}

/** Positions sent as <prefix><position>=<id>, in the order sent. */
function positions(raw: ReadonlyMap<string, string>, prefix: string): [position: number, id: number][] {
  const out: [number, number][] = [];
  for (const [key, val] of raw) {
    if (!key.startsWith(prefix)) continue;
    const pos = key.slice(prefix.length);
    if (!/^\d+$/.test(pos) || !/^\d+$/.test(val)) refuse('bad-input', `${key}=${val} should be a position and an id`);
    out.push([Number(pos), Number(val)]);
  }
  return out;
}

const groupLabel = (settings: { labels(): { group: { singular: string } } }) => settings.labels().group.singular;

/**
 * A new group. Sent constituent_<classid> or rankid_<rankid> fields, it's made
 * from those groups or subgroups (an aggregate group, for a final round).
 */
export const classAdd = action({
  name: 'class.add',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { name: field.text(), ntrophies: field.optInt() },
  async run({ db, settings, raw, log }, input) {
    const classname = columnName(input.name);
    if (classname === '') refuse('noname', `No name provided for the new ${groupLabel(settings)}`);
    const { ranks } = await classesAndRanks(db);
    const constituents = new Set<string>();
    const rankids: string[] = [];
    for (const [key] of raw) {
      if (key.startsWith('constituent_')) {
        constituents.add(key.slice('constituent_'.length));
      } else if (key.startsWith('rankid_')) {
        const r = key.slice('rankid_'.length);
        rankids.push(r);
        const cid = ranks.get(r)?.classid;
        constituents.add(cid === undefined || cid === null ? '' : String(cid));
      }
    }
    let classid: number;
    if (constituents.size === 0) {
      classid = await createClass(db, classname);
      await findOrCreateRank(db, classname, classid);
    } else {
      classid = await createAggregateClass(db, classname, [...constituents], rankids, 1);
    }
    if (input.ntrophies !== undefined) await updateNtrophies(db, classid, input.ntrophies);
    log(`Added ${constituents.size ? 'combined ' : ''}${groupLabel(settings).toLowerCase()} ${classname}`);
  },
});

export const classDelete = action({
  name: 'class.delete',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { classid: field.id() },
  async run({ db, log }, { classid }) {
    if ((await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE classid = :classid', { classid }) ?? 0) > 0) {
      refuse('existing-racers', 'Unable to delete a class with racers');
    }
    log(`Removed group ${await db.value<string>('SELECT class FROM Classes WHERE classid = :classid', { classid }) ?? classid}`);
    if ((await db.value<number>('SELECT COUNT(*) FROM ConstituentClasses WHERE antecedent = :classid', { classid }) ?? 0) > 0) {
      refuse('constituent', 'Unable to delete a constituent class');
    }
    await deleteClass(db, classid);
    return { classes: await jsonAllClasses(db) };
  },
});

export const classEdit = action({
  name: 'class.edit',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { classid: field.id(), name: field.text(), ntrophies: field.optInt() },
  async run({ db, settings, log }, input) {
    const { classid } = input;
    const name = columnName(input.name);
    const old = await db.value<string>('SELECT class FROM Classes WHERE classid = :classid', { classid });
    if (old !== undefined && old !== name) log(`Renamed group ${old} to ${name}`);
    await db.run('UPDATE Classes SET class = :name WHERE classid = :classid', { classid, name });
    if (groupFormationRule(settings) === 'by-partition') {
      await db.run('UPDATE Ranks SET rank = :name WHERE classid = :classid', { classid, name });
      await db.run('UPDATE Partitions SET name = :name WHERE rankid IN (SELECT rankid FROM Ranks WHERE classid = :classid)', { classid, name });
    }
    if (input.ntrophies !== undefined) await updateNtrophies(db, classid, input.ntrophies);
  },
});

/** The groups' racing order: classid_<position>=<classid>. */
export const classOrder = action({
  name: 'class.order',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, settings, raw, log }) {
    log('Changed the order groups race in');
    for (const [sortorder, classid] of positions(raw, 'classid_')) {
      await db.run('UPDATE Classes SET sortorder = :sortorder WHERE classid = :classid', { sortorder, classid });
    }
    // Two groups in one place: move the later ones down
    for (;;) {
      const dup = await db.one<{ classid: number }>('SELECT MAX(classid) AS classid FROM Classes GROUP BY sortorder HAVING COUNT(*) > 1 LIMIT 1');
      if (!dup) break;
      await db.run('UPDATE Classes SET sortorder = sortorder + 1 WHERE classid >= :classid', { classid: dup.classid });
    }
    await reorderPartitions(db);
    await recordActionPartitionStructure(db, groupFormationRule(settings) === 'one-group');
  },
});

export const rankAdd = action({
  name: 'rank.add',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { name: field.text(), classid: field.id() },
  async run({ db, settings, log }, input) {
    const rankname = columnName(input.name);
    const { classid } = input;
    if (rankname === '') refuse('noname', `No name provided for the new ${groupLabel(settings)}`);
    if ((await db.value<number>('SELECT COUNT(*) FROM Classes WHERE classid = :classid', { classid }) ?? 0) === 0) {
      refuse('noclass', `No class has classid ${classid}`);
    }
    await db.run('INSERT INTO Ranks(rank, classid) VALUES(:name, :classid)', { name: rankname, classid });
    const rankid = (await db.value<number>('SELECT rankid FROM Ranks WHERE rank = :rankname AND classid = :classid', { rankname, classid }))!;
    await recordAction(db, { action: 'rank.*create', rank: rankname, rankid, classid });
    log(`Added subgroup ${rankname}`);
    const nranks = await db.value<number>('SELECT COUNT(*) FROM Ranks WHERE classid = :classid', { classid }) ?? 1;
    await db.run('UPDATE Ranks SET sortorder = :nranks WHERE rankid = :rankid', { nranks, rankid });
    return { classes: await jsonAllClasses(db) };
  },
});

export const rankDelete = action({
  name: 'rank.delete',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { rankid: field.id() },
  async run({ db, log }, { rankid }) {
    if ((await db.value<number>('SELECT COUNT(*) FROM Ranks WHERE classid = (SELECT classid FROM Ranks WHERE rankid = :rankid)', { rankid }) ?? 0) < 2) {
      refuse('last-rank', "Can't delete the last rank in a class");
    }
    if ((await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE rankid = :rankid', { rankid }) ?? 0) > 0) {
      refuse('existing-racers', 'Unable to delete a rank with racers');
    }
    log(`Removed subgroup ${await db.value<string>('SELECT rank FROM Ranks WHERE rankid = :rankid', { rankid }) ?? rankid}`);
    await deleteRank(db, rankid);
    return { classes: await jsonAllClasses(db) };
  },
});

export const rankEdit = action({
  name: 'rank.edit',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { rankid: field.id(), name: field.text(), ntrophies: field.optInt() },
  async run({ db, log }, input) {
    const { rankid } = input;
    const name = columnName(input.name);
    const old = await db.value<string>('SELECT rank FROM Ranks WHERE rankid = :rankid', { rankid });
    if (old !== undefined && old !== name) log(`Renamed subgroup ${old} to ${name}`);
    await db.run('UPDATE Ranks SET rank = :name WHERE rankid = :rankid', { rankid, name });
    await db.run('UPDATE Partitions SET name = :name WHERE rankid = :rankid', { rankid, name });
    if (input.ntrophies !== undefined) {
      await db.run('UPDATE Ranks SET ntrophies = :ntrophies WHERE rankid = :rankid', { rankid, ntrophies: input.ntrophies });
    }
    return { classes: await jsonAllClasses(db) };
  },
});

/** The subgroups' order: rankid_<position>=<rankid>. */
export const rankOrder = action({
  name: 'rank.order',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, raw }) {
    for (const [sortorder, rankid] of positions(raw, 'rankid_')) {
      await db.run('UPDATE Ranks SET sortorder = :sortorder WHERE rankid = :rankid', { sortorder, rankid });
    }
    for (;;) {
      const dup = await db.one<{ classid: number; rankid: number }>(
        'SELECT classid, MAX(rankid) AS rankid FROM Ranks GROUP BY classid, sortorder HAVING COUNT(*) > 1 LIMIT 1',
      );
      if (!dup) break;
      await db.run('UPDATE Ranks SET sortorder = sortorder + 1 WHERE classid = :classid AND rankid >= :rankid', dup);
    }
    await reorderPartitions(db);
  },
});

/** Removes a racer who hasn't raced (kept so Undo can put them back). */
export const racerDelete = action({
  name: 'racer.delete',
  permission: Permission.EditRacer,
  ready: currentSchema,
  input: { racer: field.id() },
  async run({ db, log }, { racer: racerid }) {
    if ((await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE racerid = :racerid', { racerid }) ?? 0) > 0) {
      refuse('scheduled', 'Racer already appears in a race schedule.');
    }
    if ((await db.value<number>('SELECT COUNT(*) FROM Roster WHERE racerid = :racerid', { racerid }) ?? 0) > 1) {
      refuse('rosters', 'Racer already appears in more than one racing round.');
    }
    log(`Removed racer ${await racerName(db, racerid)}`);
    await keepDeletedRacer(db, racerid);
    await db.run('DELETE FROM Roster WHERE racerid = :racerid', { racerid });
    await db.run('DELETE FROM RegistrationInfo WHERE racerid = :racerid', { racerid });
    await recordAction(db, { action: 'racer.*delete', racerid });
    return { reload: true };
  },
});

export const racerUndelete = action({
  name: 'racer.undelete',
  permission: Permission.EditRacer,
  ready: currentSchema,
  input: {},
  async run({ db, log }) {
    const name = await restoreDeletedRacer(db);
    if (name === null) refuse('nothing', 'There is no deleted racer to put back.');
    log(`Put back racer ${name}`);
    return { name };
  },
});

export const classAdminCalls = [
  classAdd, classDelete, classEdit, classOrder, rankAdd, rankDelete, rankEdit, rankOrder, racerDelete, racerUndelete,
] as const;
