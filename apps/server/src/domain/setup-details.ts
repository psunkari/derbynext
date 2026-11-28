// Setup page details: the state of each set-up step (database, schema,
// roster, groups, awards, settings) shown on the Set-Up page (/api/setup-details) and returned by
// setup-related actions.

import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hosted } from '../db/race-db.ts';
import { Settings } from '../db/settings.ts';
import { EXPECTED_SCHEMA_VERSION } from '../db/sql-scripts.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { escapeHtml } from '../http/html.ts';
import { plural } from '../text/english.ts';

export interface SetupEnvironment {
  connection: string | null;
  db: TypedDb | null;
  configDir: string;
  configDirShown: string;
  defaultDatabaseDirectory: string;
  timezone: string;
}

export function settingsLocked(configDir: string): boolean {
  return hosted() || existsSync(join(configDir, 'settings.lock'));
}

function connectionToHtml(connection: string): string {
  if (connection.startsWith('sqlite:')) return 'SQLITE: ' + escapeHtml(connection.slice(7));
  if (connection.startsWith('odbc:')) {
    const dsn = /DSN=([^;]*);/.exec(connection);
    if (dsn) return 'ODBC: ' + escapeHtml(dsn[1]);
  }
  return escapeHtml(connection);
}

const pad3 = (n: number | string) => String(n).padStart(3, '0');

function pluralToBe(n: number, single: string, many: string): string {
  if (n === 0) return `are no ${many}`;
  if (n === 1) return `is one ${single}`;
  return `are ${n} ${many}`;
}

const is = (path: string, test: (p: string) => boolean): boolean => {
  try { return test(path); } catch { return false; }
};
const isDir = (p: string) => is(p, (x) => statSync(x).isDirectory());
const can = (p: string, mode: number) => is(p, (x) => { accessSync(x, mode); return true; });

interface Inspection {
  schema_status: string;
  schema_button: string;
  schema_message: string;
  group_label: string;
  group_label_lc: string;
  nracers: number;
  dens: string[];
  div_rule: string;
  nawards: number;
  nheats: number;
  nresults: number;
  'fake-racers': number;
  settings_icon: string;
  settings_details: string;
  writable: boolean;
}

async function inspectDatabase(db: TypedDb, locked: boolean): Promise<Inspection> {
  const settings = await Settings.load(db);
  const result: Inspection = {
    schema_status: 'trouble',
    schema_button: 'disabled',
    schema_message: "<p><span class='trouble'>Schema not available without a database; configure the database first.</span></p>",
    group_label: 'Den',
    group_label_lc: 'den',
    nracers: 0,
    dens: [],
    div_rule: 'by-partition',
    nawards: 0,
    nheats: 0,
    nresults: 0,
    'fake-racers': 0,
    settings_icon: 'unknown',
    settings_details: 'No photo directories defined.',
    writable: false,
  };
  try {
    const schema = settings.integer('schema', 1);
    result.group_label = settings.string('partition-label', 'Den');
    result.group_label_lc = result.group_label.toLowerCase();
    result.nracers = await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo') ?? 0;
    result.nawards = await db.value<number>('SELECT COUNT(*) FROM Awards') ?? 0;
    result.nheats = await db.value<number>('SELECT COUNT(DISTINCT heat) FROM RaceChart') ?? 0;
    result.nresults = await db.value<number>(
      'SELECT COUNT(DISTINCT heat) FROM RaceChart WHERE finishtime IS NOT NULL  OR finishplace IS NOT NULL',
    ) ?? 0;
    result['fake-racers'] = settings.integer('fake-racers', 0);
    const old = schema < 2;
    result.dens = (await db.all<{ class: string }>(
      'SELECT class FROM Classes'
      + (schema < 3 ? '' : " WHERE constituents IS NULL or constituents = ''")
      + ` ORDER BY ${old ? 'class' : 'sortorder'}`,
    )).map((r) => r.class);
    result.div_rule = settings.string('group-formation-rule', 'by-partition');
    if (schema === EXPECTED_SCHEMA_VERSION) {
      result.schema_status = 'ok';
      result.schema_button = 're-initialize';
      result.schema_message = `<p>Schema version is S1${pad3(schema)}, as expected.`
        + (!locked ? "<br/> You can <a href='import?what=snapshot'>Import a database</a> if you previously captured one." : '')
        + '</p>\n';
    } else {
      result.schema_status = 'unknown';
      result.schema_button = 'update';
      result.schema_message = `<p>Schema version is S1${pad3(schema)}, but <b>version S1${pad3(EXPECTED_SCHEMA_VERSION)} would be preferred.</b></p>\n`;
    }
  } catch {
    result.schema_status = 'trouble';
    result.schema_button = 'initialize';
    result.schema_message = '<p>The database needs to be initialized.</p>\n';
  }

  try {
    await db.run("DELETE FROM RaceInfo WHERE itemkey = 'NoSuchKey'");
    result.writable = true;
  } catch {
    // read-only, or no RaceInfo table
  }

  const laneCount = () => { try { return settings.laneCount(); } catch { return 0; } };
  if (locked) {
    result.settings_details = '';
    const lanes = laneCount();
    if (lanes === 0) {
      result.settings_details += "<br/><span class='trouble'>The number of lanes on the track hasn't been set.</span>";
    } else {
      result.settings_icon = 'ok';
      result.settings_details += `<br/>The track has ${lanes} lanes.`;
    }
    return result;
  }
  let racers = '';
  let cars = '';
  try {
    racers = settings.string('photo-directory', '');
    cars = settings.string('car-photo-directory', '');
    result.settings_details = `Racer photos: ${racers}<br/>\nCar photos: ${cars}`;
  } catch {
    // no RaceInfo table
  }
  const lanes = laneCount();
  if (!isDir(racers) || !can(racers, constants.R_OK) || !isDir(cars) || !can(cars, constants.R_OK)) {
    result.settings_icon = 'trouble';
  } else if (!can(racers, constants.W_OK) || !can(cars, constants.W_OK)) {
    result.settings_icon = 'readonly';
  } else if (lanes === 0) {
    result.settings_icon = 'unknown';
    result.settings_details += "<br/><span class='trouble'>The number of lanes on the track hasn't been set.</span>";
  } else {
    result.settings_icon = 'ok';
    result.settings_details += `<br/>The track has ${lanes} lanes.`;
  }
  return result;
}

function diagnoseConfiguration(env: SetupEnvironment): Inspection & { db_message: string } {
  const configFile = join(env.configDir, 'derbynext.json');
  const legacyFile = join(env.configDir, 'config-database.inc');
  let message: string;
  if (env.connection !== null) {
    message = "<p><span class='trouble'>There was a problem opening the database.</span></p>\n";
  } else if (existsSync(configFile) || existsSync(legacyFile)) {
    message = "<p><span class='trouble'>The configuration file could not be read</span></p>\n";
  } else if (!isDir(env.configDir)) {
    message = `<p><span class='trouble'>You need to create a <b>'${env.configDirShown}'</b> directory, and make it writable.<span></p>\n`;
  } else if (!can(env.configDir, constants.W_OK)) {
    message = `<p><span class='trouble'>The <b>'${env.configDirShown}'</b> directory exists, but isn't writable.</span></p>\n`;
  } else {
    message = "<p><span class='trouble'>Schema not available without a database; configure the database first.</span></p>";
  }
  return {
    db_message: message,
    schema_status: 'unknown',
    schema_button: 'disabled',
    schema_message: "<p>The database schema isn't available without a database; configure the database first.</p>",
    group_label: 'Den',
    group_label_lc: 'den',
    nracers: 0,
    dens: [],
    div_rule: 'by-partition',
    nawards: 0,
    nheats: 0,
    nresults: 0,
    'fake-racers': 0,
    settings_icon: 'unknown',
    settings_details: 'No photo directories defined.',
    writable: false,
  };
}

function stamp(timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}`;
}

export async function setupPageDetails(env: SetupEnvironment): Promise<Record<string, unknown>> {
  const locked = settingsLocked(env.configDir);
  let dbMessage = connectionToHtml(env.connection ?? '');
  const dbOk = env.connection !== null && env.db !== null;
  let schema: Inspection;
  if (dbOk) {
    schema = await inspectDatabase(env.db!, locked);
    dbMessage = schema.schema_status === 'ok' && !schema.writable
      ? `<p>${dbMessage}<br/><span class='trouble'>The database is read-only.</span></p>\n`
      : `<p>${dbMessage}</p>\n`;
  } else {
    const diagnosis = diagnoseConfiguration(env);
    schema = diagnosis;
    dbMessage = diagnosis.db_message;
  }

  const sqlitePath = env.defaultDatabaseDirectory + '/' + stamp(env.timezone) + '.sqlite';
  const formFields: Record<string, unknown> = {
    drivers: ['sqlite'],
    radio: 'sqlite',
    sqlite_path: sqlitePath,
    connection_string: 'sqlite:' + sqlitePath,
  };
  if (env.connection) {
    formFields.connection_string = env.connection;
    if (env.connection.startsWith('sqlite:')) formFields.sqlite_path = env.connection.slice(7);
    // A hosted race has no file: its name stands where the file would be
    else if (env.connection.startsWith('race:')) formFields.sqlite_path = env.connection;
  }

  return {
    locked,
    database: { status: dbOk ? 'ok' : 'trouble', writable: schema.writable, details: dbMessage },
    schema: { status: schema.schema_status, button: schema.schema_button, details: schema.schema_message },
    purge: { nracers: schema.nracers, nawards: schema.nawards, nheats: schema.nheats, nresults: schema.nresults },
    roster: {
      status: schema.nracers === 0 ? 'unknown' : 'ok',
      count: schema.nracers,
      fake: schema['fake-racers'],
      details: `<p>There ${pluralToBe(schema.nracers, 'racer', 'racers')} registered.`
        + '  (Visit the <a href="checkin">Check-In page</a> to enter individual racers.)</p>\n',
    },
    groups: {
      status: schema.dens.length === 0 ? 'unknown' : 'ok',
      label: schema.group_label,
      plural: plural(schema.group_label),
      details: '<p>'
        + (schema.div_rule === 'by-partition' ? `Racing by ${schema.group_label_lc}: `
          : schema.div_rule === 'one-group' ? 'Racing as one big group: ' : 'Customized groups: ')
        + (schema.dens.length === 0 ? `There are no ${plural(schema.group_label_lc)} defined.` : schema.dens.join(', '))
        + '</p>\n',
    },
    awards: {
      status: schema.nawards === 0 ? 'unknown' : 'ok',
      details: `<p>There ${pluralToBe(schema.nawards, 'award', 'awards')} defined.`
        + '  (Visit the <a href="awards-editor">Awards Editor page</a> to enter individual awards.)</p>\n',
    },
    settings: { status: schema.settings_icon, details: `<p>${schema.settings_details}</p>\n` },
    form_fields: formFields,
  };
}
