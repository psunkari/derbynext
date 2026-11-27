// Dens (partitions): adding, renaming, removing and reordering them, and how
// racers are grouped from them (the group formation rule).

import { action, field, refuse } from '../calls/define.ts';
import type { Settings } from '../db/settings.ts';
import { currentSchema } from '../db/schema.ts';
import {
  cleanUpEmptyClassesAndRanks,
  formGroupsByRule,
  groupFormationRule,
  recordActionPartitionStructure,
} from '../domain/groups.ts';
import { findOrCreatePartition, trimWhitespace } from '../domain/racers.ts';
import { Permission } from '../session/permissions.ts';

const partitionLabelLc = (settings: Settings) => settings.labels().partition.singular.toLowerCase();

export const partitionAdd = action({
  name: 'partition.add',
  permission: Permission.ControlRace | Permission.SetUp,
  ready: currentSchema,
  input: { name: field.textOr('') },
  async run({ db, settings, log }, input) {
    const name = trimWhitespace(input.name);
    if (name === '') refuse('no-name', `A ${partitionLabelLc(settings)} must have a name.`);
    if (await db.value<number>('SELECT partitionid FROM Partitions WHERE name = :name', { name }) !== undefined) {
      refuse('already-exists', `A ${partitionLabelLc(settings)} named ${name} already exists.`);
    }
    log(`Added ${partitionLabelLc(settings)} ${name}`);
    return { partitionid: await findOrCreatePartition(db, name) };
  },
});

export const partitionEdit = action({
  name: 'partition.edit',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { partitionid: field.id(), name: field.textOr('') },
  async run({ db, settings, log }, input) {
    const name = trimWhitespace(input.name);
    const { partitionid } = input;
    const old = await db.value<string>('SELECT name FROM Partitions WHERE partitionid = :partitionid', { partitionid });
    if (name === '') refuse('empty-name', 'Name must not be empty');
    if ((await db.value<number>('SELECT COUNT(*) FROM Partitions WHERE name = :name AND partitionid <> :partitionid', { name, partitionid }) ?? 0) !== 0) {
      refuse('name-taken', `The name ${name} is already in use.`);
    }
    await db.run('UPDATE Partitions SET name = :name WHERE partitionid = :partitionid', { name, partitionid });
    if (old !== undefined && old !== name) log(`Renamed ${partitionLabelLc(settings)} ${old} to ${name}`);
    if (groupFormationRule(settings) === 'by-partition') {
      await db.run(
        'UPDATE Classes SET class = :name WHERE classid = (SELECT classid FROM Partitions INNER JOIN Ranks'
        + ' ON Partitions.rankid = Ranks.rankid WHERE partitionid = :partitionid)',
        { name, partitionid },
      );
    }
    await db.run('UPDATE Ranks SET rank = :name WHERE rankid = (SELECT rankid FROM Partitions WHERE partitionid = :partitionid)', { name, partitionid });
  },
});

export const partitionDelete = action({
  name: 'partition.delete',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { partitionid: field.id() },
  async run({ db, settings, log }, { partitionid }) {
    if ((await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE partitionid = :partitionid', { partitionid }) ?? 0) > 0) {
      refuse('in-use', `The ${partitionLabelLc(settings)} cannot be deleted because it has racers assigned`);
    }
    const row = await db.one<{ classid: number; rankid: number }>(
      'SELECT classid, rankid FROM Partitions JOIN Ranks USING (rankid) WHERE partitionid = :partitionid', { partitionid },
    );
    log(`Removed ${partitionLabelLc(settings)} ${await db.value<string>('SELECT name FROM Partitions WHERE partitionid = :partitionid', { partitionid }) ?? partitionid}`);
    await db.run('DELETE FROM Partitions WHERE partitionid = :partitionid', { partitionid });
    if (row) {
      const { classid, rankid } = row;
      if ((await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE rankid = :rankid', { rankid }) ?? 0) === 0) {
        await db.run('DELETE FROM Ranks WHERE rankid = :rankid', { rankid });
      }
      if (
        groupFormationRule(settings) === 'by-partition'
        && (await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE classid = :classid', { classid }) ?? 0) === 0
      ) {
        await db.run('DELETE FROM Ranks WHERE classid = :classid', { classid });
        await db.run('DELETE FROM RaceChart WHERE roundid IN (SELECT roundid FROM Rounds WHERE classid = :classid)', { classid });
        await db.run('DELETE FROM Roster WHERE roundid IN (SELECT roundid FROM Rounds WHERE classid = :classid)', { classid });
        await db.run('DELETE FROM Rounds WHERE classid = :classid', { classid });
        await db.run('DELETE FROM Playlist WHERE classid = :classid', { classid });
        await db.run('DELETE FROM ConstituentClasses WHERE antecedent = :classid', { classid });
        await db.run('DELETE FROM Classes WHERE classid = :classid', { classid });
        await db.run("DELETE FROM RaceInfo WHERE itemkey = 'full-field-calc' AND itemvalue = :value", { value: String(classid) });
      }
    }
    await recordActionPartitionStructure(db, groupFormationRule(settings) === 'one-group');
  },
});

/** The dens' order: partitionid_<position>=<partitionid>. Groups made from dens follow it. */
export const partitionOrder = action({
  name: 'partition.order',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, settings, raw, log }) {
    log(`Changed the order of the ${settings.labels().partition.plural.toLowerCase()}`);
    for (const [key, val] of raw) {
      const pos = /^partitionid_(\d+)$/.exec(key)?.[1];
      if (pos === undefined) continue;
      if (!/^\d+$/.test(val)) refuse('bad-input', `${key} should be a den's id`);
      await db.run('UPDATE Partitions SET sortorder = :sortorder WHERE partitionid = :partitionid', { sortorder: Number(pos), partitionid: Number(val) });
    }
    // Two dens in one place: move the later ones down
    for (;;) {
      const dup = await db.one<{ partitionid: number }>(
        'SELECT MAX(partitionid) AS partitionid FROM Partitions GROUP BY sortorder HAVING COUNT(*) > 1 LIMIT 1',
      );
      if (!dup) break;
      await db.run('UPDATE Partitions SET sortorder = sortorder + 1 WHERE partitionid >= :partitionid', dup);
    }
    const rule = groupFormationRule(settings);
    if (rule === 'by-partition') {
      await db.exec(
        'UPDATE Classes SET sortorder = (SELECT Partitions.sortorder FROM Partitions INNER JOIN Ranks'
        + ' ON Partitions.rankid = Ranks.rankid WHERE Ranks.classid = Classes.classid)',
      );
    } else if (rule === 'one-group') {
      await db.exec('UPDATE Ranks SET sortorder = (SELECT Partitions.sortorder FROM Partitions WHERE Partitions.rankid = Ranks.rankid)');
    }
  },
});

/** Race each den as its own group, everyone as one group, or custom groups: only before any results. */
export const partitionApplyRule = action({
  name: 'partition.apply-rule',
  permission: Permission.ControlRace | Permission.SetUp,
  ready: currentSchema,
  input: { rule: field.oneOf(['one-group', 'by-partition', 'custom']) },
  async run({ db, settings, log }, { rule }) {
    if ((await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE finishtime IS NOT NULL OR finishplace IS NOT NULL') ?? 0) > 0) {
      refuse('results-exist', 'Racing results already exist.');
    }
    await settings.set('group-formation-rule', rule);
    await formGroupsByRule(db, rule);
    await cleanUpEmptyClassesAndRanks(db, settings);
    await recordActionPartitionStructure(db, groupFormationRule(settings) === 'one-group');
    await settings.set('use-subgroups', rule === 'by-partition' ? 0 : 1);
    log(rule === 'by-partition' ? `Racing each ${partitionLabelLc(settings)} as its own group`
      : rule === 'one-group' ? 'Racing everyone as one group' : 'Racing in custom groups');
  },
});

export const partitionAdminCalls = [partitionAdd, partitionEdit, partitionDelete, partitionOrder, partitionApplyRule] as const;
