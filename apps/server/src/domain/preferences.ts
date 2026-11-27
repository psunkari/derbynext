// Reads a preferences file (groups, subgroups, aggregates, awards, and settings)
// into the database.

import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { groupFormationRule } from './groups.ts';
import {
  createPartitionInExistingRank,
  findOrCreateClass,
  findOrCreatePartition,
  findOrCreateRank,
  recordAction,
  trimWhitespace,
} from './racers.ts';

const BOOL_SETTINGS: Record<string, string> = {
  'use-subgroups': 'use-subgroups',
  'one-trophy-per': 'one-trophy-per',
  'reverse-lanes': 'reverse-lanes',
  'show-car-photos-on-deck': 'show-cars-on-deck',
  'show-car-photos-rr': 'show-car-photos-rr',
  'show-racer-photos-rr': 'show-racer-photos-rr',
  'upload-videos': 'upload-videos',
  'use-master-sched': 'use-master-sched',
  'use-points': 'use-points',
  'use-xbs': 'use-xbs',
  'warn-no-timer': 'warn-no-timer',
};

const STRING_SETTINGS: Record<string, string> = {
  'n-lanes': 'lane_count',
  'track-length': 'track-length',
  'n-pack-trophies': 'n-pack-trophies',
  'n-den-trophies': 'n-den-trophies',
  'n-rank-trophies': 'n-rank-trophies',
  'name-style': 'name-style',
  'xbs-award': 'xbs-award',
  'partition-label': 'partition-label',
  'photos-on-now-racing': 'photos-on-now-racing',
  'supergroup-label': 'supergroup-label',
  'update-period': 'update-period',
  'replay-skipback': 'replay-skipback',
  'replay-num-showings': 'replay-num-showings',
  'replay-rate': 'replay-rate',
  'unused-lane-mask': 'unused-lane-mask',
  'max-runs-per-car': 'max-runs-per-car',
  'rotation-schedule': 'rotation-schedule',
  'finish-formatting': 'finish-formatting',
  'scoring': 'scoring',
  'now-racing-linger-ms': 'now-racing-linger-ms',
  'racing_scene': 'racing_scene',
  'ballot_password': 'ballot_password',
  'group-formation-rule': 'group-formation-rule',
  'car-numbering': 'car-numbering',
};

async function createAward(db: TypedDb, awardname: string, awardtype: string, classid: number, rankid: number): Promise<void> {
  const name = trimWhitespace(awardname);
  await db.run(
    'INSERT INTO Awards(awardname, awardtypeid, classid, rankid, racerid, sort)'
    + ' VALUES(:awardname, (SELECT awardtypeid FROM AwardTypes WHERE awardtype = :awardtype),'
    + '        :classid, :rankid, NULL, (SELECT 1 + MAX(sort) FROM Awards))',
    { awardname: name, awardtype, classid, rankid },
  );
  await recordAction(db, { action: 'award.*create', awardname: name, awardtype, classid, rankid });
}

export type PreferencesResult = { ok: true } | { ok: false; code: string; description: string };

export async function setPreferences(db: TypedDb, content: string): Promise<PreferencesResult> {
  const settings = await Settings.load(db);
  const fail = (code: string, description: string): PreferencesResult => ({ ok: false, code, description });
  let group: number | null = null;
  let subgroup: number | null = null;
  let aggregate: number | null = null;
  let aggClassids: number[] = [];
  let aggRankids: number[] = [];
  let lineno = 0;
  for (const raw of content.split(/\r\n|\n|\r/)) {
    ++lineno;
    const line = trimWhitespace(raw);
    if (line.length === 0 || line[0] === '#' || line.startsWith('//')) continue;
    const eqAt = line.indexOf('=');
    let tag = trimWhitespace(eqAt < 0 ? line : line.slice(0, eqAt));
    const val = eqAt < 0 ? undefined : trimWhitespace(line.slice(eqAt + 1));
    let arg: string | undefined;
    const sp = tag.indexOf(' ');
    if (sp >= 0) {
      arg = trimWhitespace(tag.slice(sp + 1));
      tag = tag.slice(0, sp);
    }

    if (tag === 'GROUP' && val !== undefined) {
      if (group !== null || aggregate !== null) return fail('group-within-group', `At line ${lineno}, GROUP ${val} within another group or aggregate`);
      group = await findOrCreateClass(db, val);
      continue;
    }
    if (tag === 'ENDGROUP') {
      if (group === null) return fail('endgroup-no-group', `At line ${lineno}, ENDGROUP without GROUP`);
      group = null;
      continue;
    }
    if (tag === 'SUBGROUP' && val !== undefined) {
      if (group === null) return fail('subgroup-needs-a-group', `At line ${lineno}, SUBGROUP ${val} without an enclosing GROUP`);
      if (subgroup !== null) return fail('subgroup-within-subgroup', `At line ${lineno}, SUBGROUP ${val} within another subgroup`);
      subgroup = await findOrCreateRank(db, val, group, false);
      await createPartitionInExistingRank(db, val, subgroup);
      continue;
    }
    if (tag === 'ENDSUBGROUP') {
      if (subgroup === null) return fail('endsubgroup-no-subgroup', `At line ${lineno}, ENDSUBGROUP without SUBGROUP`);
      subgroup = null;
      continue;
    }
    if (tag === 'SIMPLE' && val !== undefined) {
      if (arg === 'GROUP') {
        if (group !== null || aggregate !== null) return fail('group-within-group', `At line ${lineno}, GROUP ${val} within another group or aggregate`);
        const classid = await findOrCreateClass(db, val);
        await createPartitionInExistingRank(db, val, await findOrCreateRank(db, val, classid, false));
        continue;
      }
      // Anything else counts as SIMPLE SUBGROUP: DerbyNet tested ($arg = 'SUBGROUP'). (DerbyNet)
      if (group === null) return fail('subgroup-needs-a-group', `At line ${lineno}, SUBGROUP ${val} without an enclosing GROUP`);
      await createPartitionInExistingRank(db, val, await findOrCreateRank(db, val, group, false));
      continue;
    }
    if (tag === 'SEGMENT' && val !== undefined) {
      if (await db.value<number>('SELECT partitionid FROM Partitions WHERE name = :val', { val }) !== undefined) {
        return fail('division-exists', `At line ${lineno} , SEGMENT ${val} already exists.`);
      }
      if (subgroup !== null) {
        await createPartitionInExistingRank(db, val, subgroup);
      } else if (group !== null) {
        await createPartitionInExistingRank(db, val, await findOrCreateRank(db, val, group, false));
      } else {
        const minClass = await db.value<number>('SELECT COALESCE(MIN(classid), -1) FROM Classes');
        if (groupFormationRule(settings) === 'one-group' && minClass !== undefined && minClass !== 0) {
          await findOrCreateClass(db, 'All Racers');
        }
        await findOrCreatePartition(db, val);
      }
      if (arg !== undefined) await db.run('UPDATE Partitions SET sortorder = :arg WHERE name = :val', { val, arg });
      continue;
    }
    if (tag === 'AWARD' && val !== undefined) {
      await createAward(db, val, 'Design General', group === null || subgroup !== null ? 0 : group, subgroup ?? 0);
      continue;
    }
    if (tag === 'AGGREGATE' && val !== undefined) {
      if (group !== null) return fail('aggregate-within', `At line ${lineno}, AGGREGATE ${val} within a group.`);
      aggregate = await findOrCreateClass(db, val, false);
      aggClassids = [];
      aggRankids = [];
      continue;
    }
    if (tag === 'ENDAGGREGATE') {
      if (aggregate === null) return fail('endaggregate-no-aggregate', `At line ${lineno}, ENDAGGREGATE without an aggregate.`);
      if (aggRankids.length > 0) {
        await db.run('UPDATE Classes SET rankids = :rankids, durable = 1 WHERE classid = :classid', {
          classid: aggregate,
          rankids: aggRankids.join(','),
        });
      }
      if (aggClassids.length > 0) {
        const unique = [...new Set(aggClassids.map(String))];
        await db.run('UPDATE Classes SET constituents = :classids, durable = 1 WHERE classid = :classid', {
          classid: aggregate,
          classids: unique.join(','),
        });
        await db.run('DELETE FROM ConstituentClasses WHERE dependent = :dep', { dep: aggregate });
        for (const ante of unique) {
          await db.run('INSERT INTO ConstituentClasses(antecedent, dependent) VALUES(:a, :d)', { a: ante, d: aggregate });
        }
      }
      aggregate = null;
      continue;
    }
    if (tag === 'NTROPHIES' && val !== undefined) {
      if (subgroup !== null) {
        await db.run('UPDATE Ranks SET ntrophies = :ntrophies WHERE rankid = :rankid', { ntrophies: val, rankid: subgroup });
        continue;
      }
      if (group !== null || aggregate !== null) {
        await db.run('UPDATE Classes SET ntrophies = :ntrophies WHERE classid = :classid', {
          ntrophies: val,
          classid: group ?? aggregate,
        });
        continue;
      }
      return fail('ntrophies', `At line ${lineno}, NTROPHIES without context.`);
    }
    if (tag === 'CONSTITUENTGROUP') {
      tag = 'CONSTITUENT';
      arg = 'GROUP';
    }
    if (tag === 'CONSTITUENTSUBGROUP') {
      tag = 'CONSTITUENT';
      arg = 'SUBGROUP';
    }
    if (tag === 'CONSTITUENT' && arg === 'GROUP' && val !== undefined) {
      if (aggregate === null) return fail('constituentgroup', `At line ${lineno}, no aggregate`);
      if (aggRankids.length > 0) return fail('constituentgroup-rank', `At line ${lineno}, constituentgroup for ranks`);
      aggClassids.push(await findOrCreateClass(db, val));
      continue;
    }
    if (tag === 'CONSTITUENT' && arg === 'SUBGROUP' && val !== undefined) {
      if (aggregate === null) return fail('constituentsubgroup', `At line ${lineno}, no aggregate`);
      if (aggRankids.length === 0 && aggClassids.length > 0) {
        return fail('constituentsubgroup-rank', `At line ${lineno}, constituentgroup for classes`);
      }
      const rank = await db.one<{ rankid: number; classid: number }>('SELECT rankid, classid FROM Ranks WHERE rank = :name', { name: val });
      if (!rank) return fail('no-such-rank', `At line ${lineno}, constituentsubgroup ${val} not found.`);
      aggRankids.push(rank.rankid);
      aggClassids.push(rank.classid);
      continue;
    }

    if (val === undefined) {
      const key = BOOL_SETTINGS[tag];
      if (key) {
        await settings.set(key, '1');
        continue;
      }
      const off = tag.startsWith('no-') ? BOOL_SETTINGS[tag.slice(3)] : undefined;
      if (off) {
        await settings.set(off, '0');
        continue;
      }
    } else {
      const key = STRING_SETTINGS[tag];
      if (key) {
        await settings.set(key, val);
        continue;
      }
    }
    return fail('prefs-syntax', `Preferences file syntax, line ${lineno}: ${line} (${val ?? ''})`);
  }

  const validSort = await db.value<number>(
    'SELECT MIN(sortorder) = 1 AND COUNT(*) = 1 FROM Partitions p'
    + ' WHERE 1 <> (SELECT COUNT(*) FROM Partitions q WHERE q.sortorder = p.sortorder - 1)',
  );
  if (!validSort) {
    return fail('partition-suborder', 'Partition sortorder fails.');
  }
  return { ok: true };
}

/** Writes groups and subgroups compactly (SIMPLE GROUP / SIMPLE SUBGROUP when nothing's inside), as DerbyNet did. */
class PreferenceWriter {
  #out = '';
  #group = '';
  #simpleGroup = false;
  #subgroup = '';
  #simpleSubgroup = false;
  #matchingSubgroupSeen = false;
  #depth = 0;

  raw(s: string): void {
    this.#out += '  '.repeat(this.#depth) + s;
  }

  write(s: string): void {
    this.#flushGroup();
    this.#flushSubgroup();
    this.raw(s);
  }

  #flushGroup(): void {
    if (!this.#simpleGroup) return;
    this.raw(`GROUP = ${this.#group}\n`);
    ++this.#depth;
    if (this.#matchingSubgroupSeen) this.raw(`SIMPLE SUBGROUP = ${this.#group}\n`);
    this.#group = '';
    this.#simpleGroup = false;
  }

  #flushSubgroup(): void {
    if (!this.#simpleSubgroup) return;
    this.#flushGroup();
    this.raw(`SUBGROUP = ${this.#subgroup}\n`);
    ++this.#depth;
    this.#subgroup = '';
    this.#simpleSubgroup = false;
  }

  beginGroup(group: string): void {
    this.#group = group;
    this.#simpleGroup = true;
    this.#subgroup = '';
    this.#matchingSubgroupSeen = false;
  }

  endGroup(): void {
    if (this.#simpleGroup) {
      if (this.#matchingSubgroupSeen) {
        this.raw(`SIMPLE GROUP = ${this.#group}\n`);
      } else {
        this.raw(`GROUP = ${this.#group}\n`);
        this.raw('### Empty group!\n');
        this.raw('ENDGROUP\n');
      }
    } else {
      --this.#depth;
      this.raw('ENDGROUP\n');
    }
    this.#group = '';
    this.#subgroup = '';
  }

  beginSubgroup(subgroup: string): void {
    this.#subgroup = subgroup;
    this.#simpleSubgroup = true;
  }

  endSubgroup(): void {
    if (this.#simpleSubgroup) {
      if (this.#simpleGroup) {
        if (this.#subgroup === this.#group) {
          this.#matchingSubgroupSeen = true;
        } else {
          this.#flushGroup();
          this.raw(`SIMPLE SUBGROUP = ${this.#subgroup}\n`);
        }
      } else {
        this.raw(`SIMPLE SUBGROUP = ${this.#subgroup}\n`);
      }
    } else {
      --this.#depth;
      this.raw('ENDSUBGROUP\n');
    }
    this.#simpleSubgroup = false;
  }

  toString(): string {
    return this.#out;
  }
}

/** Settings written when a database is made (or assumed when missing): not worth saving. */
const DEFAULT_SETTINGS: Record<string, string> = {
  'photos-on-now-racing': 'head',
  'show-cars-on-deck': '1',
  'show-racer-photos-rr': '1',
  'show-car-photos-rr': '1',
  'upload-videos': '1',
  'lane-colors': '',
};

const tagFor = (map: Record<string, string>, key: string): string | undefined =>
  Object.keys(map).find((tag) => map[tag] === key);

/**
 * The race's set-up as a preferences file (the inverse of setPreferences):
 * groups and subgroups with their trophies and design awards, the
 * race-wide awards, settings that aren't defaults, and aggregates.
 */
export async function dumpPreferences(db: TypedDb, today: string): Promise<string> {
  const settings = await Settings.load(db);
  const w = new PreferenceWriter();
  const awards = async (where: string, params: Record<string, number> = {}) => await db.all<{ awardname: string }>(
    `SELECT awardname FROM Awards WHERE ${where} AND awardtypeid <> 2 AND awardtypeid <> 5 ORDER BY sort`, params);
  w.raw(`# Preferences written ${today}\n\n`);
  const rule = groupFormationRule(settings);
  if (rule !== 'by-partition') w.raw(`group-formation-rule = ${rule}\n`);
  w.raw('\n');

  let prev: number | null = null;
  for (const row of await db.all<{ class: string; classid: number; rank: string; rankid: number; ntrophies: number; rank_ntrophies: number }>(
    'SELECT class, classid, rank, rankid, Classes.ntrophies, Ranks.ntrophies AS rank_ntrophies'
    + ' FROM Ranks JOIN Classes USING (classid) JOIN Partitions USING (rankid)'
    + ' ORDER BY Classes.sortorder, Ranks.sortorder, Classes.classid, Ranks.rankid, Partitions.partitionid')) {
    if (row.classid !== prev) {
      if (prev !== null) w.endGroup();
      w.beginGroup(row.class);
      prev = row.classid;
      if (Number(row.ntrophies) >= 0) w.write(`NTROPHIES = ${row.ntrophies}\n`);
      for (const a of await awards('classid = :classid AND rankid = 0', { classid: row.classid })) w.write(`AWARD = ${a.awardname}\n`);
    }
    w.beginSubgroup(row.rank);
    if (Number(row.rank_ntrophies) >= 0) w.write(`NTROPHIES = ${row.rank_ntrophies}\n`);
    for (const a of await awards('rankid = :rankid', { rankid: row.rankid })) w.write(`AWARD = ${a.awardname}\n`);
    w.endSubgroup();
  }
  if (prev !== null) w.endGroup();

  const general = await awards('classid = 0 AND rankid = 0');
  if (general.length) w.raw('\n');
  for (const a of general) w.raw(`AWARD = ${a.awardname}\n`);

  let first = true;
  for (const info of await db.all<{ itemkey: string; itemvalue: string | null }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid')) {
    const value = info.itemvalue ?? '';
    if (DEFAULT_SETTINGS[info.itemkey] === value || info.itemkey === 'group-formation-rule') continue;
    const boolTag = tagFor(BOOL_SETTINGS, info.itemkey);
    const stringTag = boolTag ? undefined : tagFor(STRING_SETTINGS, info.itemkey);
    if (!boolTag && !stringTag) continue;
    if (first) {
      w.raw('\n');
      first = false;
    }
    if (boolTag) w.raw(Number.parseInt(value, 10) ? `${boolTag}\n` : `no-${boolTag}\n`);
    else w.raw(`${stringTag} = ${value}\n`);
  }

  first = true;
  for (const row of await db.all<{ class: string; classid: number; ntrophies: number; rankids: string | null; constituents: string | null }>(
    "SELECT class, classid, ntrophies, rankids, constituents FROM Classes WHERE durable <> 0 AND (rankids <> '' OR constituents <> '')")) {
    if (first) {
      w.raw('\n');
      first = false;
    }
    w.raw(`AGGREGATE = ${row.class}\n`);
    if (Number(row.ntrophies) >= 0) w.raw(`  NTROPHIES = ${row.ntrophies}\n`);
    // (An aggregate's own awards aren't written: reading them back would make them race-wide.)
    if (row.rankids) {
      for (const rankid of row.rankids.split(',')) {
        const rank = await db.value<string>('SELECT rank FROM Ranks WHERE rankid = :rankid', { rankid });
        w.raw(`  CONSTITUENT SUBGROUP = ${rank ?? ''}\n`);
      }
    } else {
      for (const classid of (row.constituents ?? '').split(',')) {
        const cl = await db.value<string>('SELECT class FROM Classes WHERE classid = :classid', { classid });
        w.raw(`  CONSTITUENT GROUP = ${cl ?? ''}\n`);
      }
    }
    w.raw('ENDAGGREGATE\n');
  }
  return w.toString();
}
