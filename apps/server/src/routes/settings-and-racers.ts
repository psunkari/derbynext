// Reading and writing the race's settings, the list of groups, and changing a
// racer.

import { currentRace } from '../http/race-context.ts';
import { racerName, heatName } from '../domain/race-events.ts';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { action, field, query, refuse } from '../calls/define.ts';
import { hosted } from '../db/race-db.ts';
import { currentSchema } from '../db/schema.ts';
import type { SqlValue } from '../db/typed-db.ts';
import { jsonAllClasses } from '../domain/groups.ts';
import { toIntOrZero, trimWhitespace } from '../domain/racers.ts';
import { Permission } from '../session/permissions.ts';

type SettingType = 'checkbox' | 'int' | 'number' | undefined;

const ALL_SETTINGS: [string, string, SettingType][] = [
  ['ballot_password', 'ballot_password', undefined],
  ['car-numbering', 'car-numbering', undefined],
  ['car-photo-dir', 'car-photo-directory', undefined],
  ['do-use-subgroups', 'use-subgroups', 'checkbox'],
  ['finish-formatting', 'finish-formatting', undefined],
  ['images-dir', 'images-dir', undefined],
  ['lane-colors', 'lane-colors', undefined],
  ['log-dir', 'logs-directory', undefined],
  ['max-runs-per-car', 'max-runs-per-car', 'int'],
  ['n-den-trophies', 'n-den-trophies', 'int'],
  ['n-lanes', 'lane_count', 'int'],
  ['n-pack-trophies', 'n-pack-trophies', 'int'],
  ['n-rank-trophies', 'n-rank-trophies', 'int'],
  ['name-style', 'name-style', undefined],
  ['now-racing-linger-ms', 'now-racing-linger-ms', undefined],
  ['one-trophy-per', 'one-trophy-per', 'checkbox'],
  ['partition-label', 'partition-label', undefined],
  ['photo-dir', 'photo-directory', undefined],
  ['photos-on-now-racing', 'photos-on-now-racing', undefined],
  ['racing_scene', 'racing_scene', undefined],
  ['replay-num-showings', 'replay-num-showings', 'int'],
  ['replay-rate', 'replay-rate', 'number'],
  ['replay-skipback', 'replay-skipback', 'number'],
  ['reverse-lanes', 'reverse-lanes', 'checkbox'],
  ['rotation-schedule', 'rotation-schedule', undefined],
  ['scoring', 'scoring', undefined],
  ['show-car-photos-on-deck', 'show-cars-on-deck', 'checkbox'],
  ['show-car-photos-rr', 'show-car-photos-rr', 'checkbox'],
  ['show-racer-photos-rr', 'show-racer-photos-rr', 'checkbox'],
  ['supergroup-label', 'supergroup-label', undefined],
  ['timer-send-logs', 'timer-send-logs', undefined],
  ['track-length', 'track-length', 'number'],
  ['unused-lane-mask', 'unused-lane-mask', undefined],
  ['update-period', 'update-period', undefined],
  ['upload-videos', 'upload-videos', 'checkbox'],
  ['use-master-sched', 'use-master-sched', 'checkbox'],
  ['use-points', 'use-points', 'checkbox'],
  ['use-xbs', 'use-xbs', 'checkbox'],
  ['video-dir', 'video-directory', undefined],
  ['warn-no-timer', 'warn-no-timer', 'checkbox'],
  ['xbs-award', 'xbs-award', undefined],
];

const NUMERIC = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

/** Settings only the organizers may read: passwords, salts, and secrets (the one family codes come from). */
const isSecret = (key: string) => key.includes('password') || key.includes('secret') || key.includes('salt');
const READS_SECRETS = Permission.SetUp | Permission.Judging;

const HOSTED_READ = Permission.ViewRaceResults | Permission.PresentAwards | Permission.TimerMessage;

/** The settings asked for (key: a comma-separated list), or all of them. */
export const settingsList = query({
  name: 'settings.list',
  ready: currentSchema,
  input: { key: field.optText() },
  async run({ db, session, hasPermission }, input) {
    if (hosted() && !hasPermission(HOSTED_READ)) refuse('notauthorized', 'Not authorized', {}, 403);
    const secrets = hasPermission(READS_SECRETS);
    const settings: Record<string, string | null> = {};
    if (hasPermission(Permission.SetUp)) settings['db-connection'] = session.connection;
    if (input.key !== undefined) {
      for (const key of input.key.split(',')) {
        if (isSecret(key) && !secrets) continue;
        settings[key] = await db.value<string>('SELECT itemvalue FROM RaceInfo WHERE itemkey = :key ORDER BY raceinfoid', { key }) ?? null;
      }
    } else {
      for (const row of await db.all<{ itemkey: string; itemvalue: string | null }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid')) {
        if (!isSecret(row.itemkey) || secrets) settings[row.itemkey] = row.itemvalue;
      }
    }
    return { settings };
  },
});

export const classList = query({
  name: 'class.list',
  ready: currentSchema,
  input: {},
  async run({ db, hasPermission }) {
    if (hosted() && !hasPermission(HOSTED_READ)) refuse('notauthorized', 'Not authorized', {}, 403);
    return { classes: await jsonAllClasses(db) };
  },
});

/**
 * Writes the settings sent, by their form names (ALL_SETTINGS). An on/off
 * setting is sent as "<name>-checkbox", with "<name>" too when it's on.
 */
export const settingsWrite = action({
  name: 'settings.write',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, settings, session, raw, log }) {
    if (existsSync(join(session.configdir, 'settings.lock'))
        && ['photo-dir', 'car-photo-dir', 'video-dir'].some((k) => raw.has(k))) {
      refuse('locked', 'Directory settings are locked and cannot be changed.');
    }
    // Hosted: a race's photos and videos are kept only in its own folder, never elsewhere on the server
    const race = currentRace();
    if (race?.folder) {
      for (const k of ['photo-dir', 'car-photo-dir', 'video-dir']) {
        const v = raw.get(k);
        if (v === undefined || v === '') continue;
        const abs = resolve(race.folder, v);
        if (abs !== resolve(race.folder) && !abs.startsWith(resolve(race.folder) + sep)) {
          refuse('folder', 'On the hosted DerbyNext, photos and videos are kept in the race\'s own folders.');
        }
      }
    }
    if ((raw.has('n-lanes') && raw.get('n-lanes') !== (settings.get('lane_count') ?? ''))
        || (raw.has('unused-lane-mask') && raw.get('unused-lane-mask') !== (settings.get('unused-lane-mask') ?? ''))) {
      if ((await db.value<number>("SELECT COUNT(*) FROM RaceChart WHERE COALESCE(completed, '') = ''") ?? 0) > 0) {
        refuse('already-scheduled', 'Remove unraced schedules before changing lane counts.');
      }
    }
    const known = new Set<string>();
    const written: string[] = [];
    for (const [base, itemkey, type] of ALL_SETTINGS) {
      const key = type === 'checkbox' ? `${base}-checkbox` : base;
      if (!raw.has(key)) continue;
      known.add(key);
      let value = raw.get(key)!;
      if (type === 'checkbox') {
        known.add(base);
        value = raw.has(base) ? '1' : '0';
      } else if (type === 'int') {
        value = String(toIntOrZero(value));
      } else if (type === 'number' && !NUMERIC.test(value)) {
        refuse('bad-input', `${key} should be a number, not "${value}"`, { written });
      }
      await settings.set(itemkey, value);
      written.push(key);
    }
    const unknown = [...raw.keys()].filter((k) => !known.has(k) && k !== 'action');
    if (unknown.length) refuse('unrecognized', `Unrecognized setting(s): ${unknown.join(', ')}`, { written });
    if (written.length) log(`Changed settings: ${written.map((k) => k.replace(/-checkbox$/, '')).join(', ')}`);
    return { written };
  },
});

/** Changes the racer's fields sent; a new den or subgroup moves them into its first round too. */
export const racerEdit = action({
  name: 'racer.edit',
  permission: Permission.EditRacer,
  ready: currentSchema,
  input: {
    racer: field.optInt(),
    racerid: field.optInt(),
    partitionid: field.optInt(),
    rankid: field.optInt(),
    firstname: field.optText(),
    lastname: field.optText(),
    carno: field.optText(),
    carname: field.optText(),
    note_from: field.optText(),
    exclude: field.optText(),
  },
  async run({ db, log }, input) {
    const racerid = input.racer ?? input.racerid;
    if (racerid === undefined) refuse('noracer', 'No racerid provided.');
    const sets: string[] = [];
    const values: Record<string, SqlValue> = { racerid };
    const reply: { 'partition-sortorder'?: number | null; warning?: string[] } = {};
    const set = (column: string, value: SqlValue) => { sets.push(`${column} = :${column}`); values[column] = value; };

    if (input.partitionid !== undefined) {
      const { partitionid } = input;
      reply['partition-sortorder'] = await db.value<number>('SELECT sortorder FROM Partitions WHERE partitionid = :partitionid', { partitionid }) ?? null;
      const row = await db.one<{ classid: number; rankid: number }>(
        'SELECT classid, rankid FROM Ranks WHERE rankid = (SELECT rankid FROM Partitions WHERE partitionid = :partitionid)', { partitionid },
      );
      if (!row) refuse('nopartition', `Invalid segment number ${partitionid}`);
      set('partitionid', partitionid);
      set('classid', row.classid);
      set('rankid', row.rankid);
    }
    if (input.rankid !== undefined) {
      const classid = await db.value<number>('SELECT classid FROM Ranks WHERE rankid = :rankid', { rankid: input.rankid });
      if (!classid) refuse('noclass', `No class for rankid ${input.rankid}`);
      set('rankid', input.rankid);
      set('classid', classid);
    }
    if (input.firstname !== undefined) set('firstname', trimWhitespace(input.firstname));
    if (input.lastname !== undefined) set('lastname', trimWhitespace(input.lastname));
    if (input.carno !== undefined) {
      const carnumber = trimWhitespace(input.carno);
      set('carnumber', carnumber);
      if ((await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo WHERE carnumber = :carnumber AND racerid <> :racerid', { carnumber, racerid }) ?? 0) > 0) {
        reply.warning = ['Duplicate car number '];
      }
    }
    if (input.carname !== undefined) set('carname', trimWhitespace(input.carname));
    if (input.note_from !== undefined) set('note', trimWhitespace(input.note_from));
    if (input.exclude !== undefined) set('exclude', input.exclude);

    const oldClassid = await db.value<number>('SELECT classid FROM RegistrationInfo WHERE racerid = :racerid', { racerid }) ?? null;
    const oldRoundid = await db.value<number>('SELECT roundid FROM Rounds WHERE round = 1 AND classid = :classid', { classid: oldClassid }) ?? null;
    // Later assignments to a column win (a subgroup after a den)
    const unique = [...new Map(sets.map((a) => [a.split(' = ')[0], a])).values()];
    const before = await racerName(db, racerid);
    if (unique.length) await db.run(`UPDATE RegistrationInfo SET ${unique.join(', ')} WHERE racerid = :racerid`, values);
    const after = await racerName(db, racerid);
    if (unique.length) log(before === after ? `Changed racer ${after}` : `Changed racer ${before} to ${after}`);
    if (values.classid !== undefined) {
      const newRoundid = await db.value<number>('SELECT roundid FROM Rounds WHERE round = 1 AND classid = :classid', { classid: values.classid }) ?? null;
      await db.run('UPDATE Roster SET roundid = :new_roundid, classid = :classid WHERE racerid = :racerid AND roundid = :old_round_id', {
        new_roundid: newRoundid, classid: values.classid, racerid, old_round_id: oldRoundid,
      });
    }
    return reply;
  },
});

export const settingsAndRacerCalls = [settingsList, classList, settingsWrite, racerEdit] as const;
