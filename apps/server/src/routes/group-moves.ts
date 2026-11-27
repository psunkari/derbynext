// The drag-and-drop moves on the Groups page: a subgroup to another group
// (or a new one), and a den's racers to another group or subgroup.

import { action, field } from '../calls/define.ts';
import { currentSchema } from '../db/schema.ts';
import {
  cleanUpEmptyClassesAndRanks,
  groupFormationRule,
  movePartition,
  moveRank,
  recordActionPartitionStructure,
  reorderPartitions,
} from '../domain/groups.ts';
import { Permission } from '../session/permissions.ts';

export const rankMove = action({
  name: 'rank.move',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { rankid: field.id(), classid: field.int(0) },
  async run({ db, settings, log }, { rankid, classid }) {
    const rank = await db.value<string>('SELECT rank FROM Ranks WHERE rankid = :rankid', { rankid }) ?? `subgroup ${rankid}`;
    await moveRank(db, settings, rankid, classid);
    const group = await db.value<string>('SELECT class FROM Classes JOIN Ranks USING (classid) WHERE rankid = :rankid', { rankid });
    log(`Moved ${rank} into ${group ? `group ${group}` : 'its own group'}`);
  },
});

export const partitionMove = action({
  name: 'partition.move',
  permission: Permission.ControlRace,
  ready: currentSchema,
  input: {
    div_id: field.id(),
    group_field: field.oneOf(['classid', 'rankid']),
    group_id: field.int(0),
    from_group_field: field.oneOf(['', 'classid', 'rankid'], ''),
    from_group_id: field.optInt(),
  },
  async run({ db, settings, log }, input) {
    const den = await db.value<string>('SELECT name FROM Partitions WHERE partitionid = :p', { p: input.div_id }) ?? `${input.div_id}`;
    await movePartition(db, settings, input.div_id, input.group_field, input.group_id, input.from_group_field, input.from_group_id ?? null);
    await cleanUpEmptyClassesAndRanks(db, settings);
    await reorderPartitions(db);
    await recordActionPartitionStructure(db, groupFormationRule(settings) === 'one-group');
    const where = await db.one<{ class: string; rank: string }>(
      'SELECT class, rank FROM Partitions JOIN Ranks USING (rankid) JOIN Classes USING (classid) WHERE partitionid = :p', { p: input.div_id },
    );
    log(`Moved ${settings.labels().partition.singular.toLowerCase()} ${den} to ${where ? (where.rank !== where.class ? `${where.class}, ${where.rank}` : where.class) : 'its own group'}`);
  },
});

export const groupMoveCalls = [rankMove, partitionMove] as const;
