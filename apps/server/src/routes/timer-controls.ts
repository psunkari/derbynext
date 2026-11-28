// The Timer Test page's controls: which timer and port, its settings, test
// mode, remote start, its log, and what it's doing now. All take race control.

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { action, field, query, refuse } from '../calls/define.ts';
import { hosted } from '../db/race-db.ts';
import { currentRace } from '../http/race-context.ts';
import { asId, getRunningRound, jsonCurrentHeat } from '../domain/racing.ts';
import { settingsLocked } from '../domain/setup-details.ts';
import {
  hasRemoteStart,
  jsonTimerDetails,
  jsonTimerState,
  timerTestEnd,
  timerTestRecordedResults,
  timerTestStart,
  timerTestUpdateLaneMask,
} from '../domain/timer.ts';
import { Permission } from '../session/permissions.ts';

const TIMER = Permission.ControlRace;

/** A change for the timer to pick up next time it checks in (TimerSettings' pending column). */
async function pending(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {
    refuse('no-timer-settings', 'The timer hasn\'t connected yet, so its settings can\'t be changed.');
  }
}

export const timerAssignDevice = action({
  name: 'timer.assign-device',
  permission: TIMER,
  input: { device: field.text() },
  async run({ db }, { device }) {
    await pending(() => db.run('INSERT INTO TimerSettings(kind, pending) VALUES(:kind, :value)', { kind: 'pending-device', value: device }));
  },
});

export const timerAssignPort = action({
  name: 'timer.assign-port',
  permission: TIMER,
  input: { port: field.text() },
  async run({ db }, { port }) {
    await pending(() => db.run("UPDATE TimerSettings SET pending = :value WHERE kind = 'ports' AND key = 'ports'", { value: port }));
  },
});

export const timerAssignFlag = action({
  name: 'timer.assign-flag',
  permission: TIMER,
  input: { flag: field.text(), value: field.text() },
  async run({ db }, { flag, value }) {
    await pending(() => db.run("UPDATE TimerSettings SET pending = :value WHERE kind = 'flag' AND key = :key", { key: flag, value }));
  },
});

export const timerRemoteStart = action({
  name: 'timer.remote-start',
  permission: TIMER,
  input: {},
  async run({ settings }) {
    if (!hasRemoteStart(settings)) refuse('no-remote-start', 'Remote start not available.');
    await settings.set('remote-start-go', 1);
  },
});

/** Test mode on or off, or (tt-mask) which lanes the test heats use. */
export const timerTest = action({
  name: 'timer.test',
  permission: TIMER,
  input: { 'tt-mask': field.optText(), 'test-mode': field.json<boolean | number>() },
  async run({ db, settings }, input) {
    if (input['tt-mask'] !== undefined) {
      await timerTestUpdateLaneMask(db, input['tt-mask'], settings);
      // A new heat, so the timer picks up the new mask
      await timerTestStart(db, settings);
    } else if (input['test-mode'] !== undefined) {
      if (input['test-mode']) await timerTestStart(db, settings);
      else await timerTestEnd(db, settings);
    } else {
      refuse('missing-input', 'Send test-mode or tt-mask.');
    }
  },
});

export interface TimerFlag { name: string | null; type: string | null; value: string | number | null; description: string | null }

/** The timers, ports and settings the timer reported. */
export const timerSettings = query({
  name: 'timer.settings',
  permission: TIMER,
  input: {},
  async run({ db }) {
    const devices: { name: string | null; description: string | null }[] = [];
    const flags: TimerFlag[] = [];
    let ports: string | null = null;
    try {
      for (const row of await db.all<{ kind: string; key: string | null; type: string | null; value: string | null; description: string | null }>(
        'SELECT kind, key, type, value, description FROM TimerSettings ORDER BY settingid',
      )) {
        if (row.kind === 'flag') {
          flags.push({ name: row.key, type: row.type, value: row.type === 'int' ? asId(row.value) : row.value, description: row.description });
        } else if (row.kind === 'device') {
          devices.push({ name: row.key, description: row.description });
        } else if (row.kind === 'ports') {
          ports = row.value;
        }
      }
    } catch {
      // No TimerSettings table: the timer hasn't connected yet
    }
    return { ...(ports !== null ? { ports } : {}), devices, flags };
  },
});

/** The timer's log from byte seek on. */
export const timerLog = query({
  name: 'timer.log',
  permission: TIMER,
  input: { seek: field.int(0) },
  run({ settings, session }, { seek }) {
    const logName = settings.string('timer-log', '');
    let fd: number | null = null;
    if (logName !== '' && logName !== '0') {
      const logDir = settings.string('logs-directory', '');
      const raceFolder = currentRace()?.folder;
      const absLog = resolve(logName);
      const allowedBase = hosted() && raceFolder ? resolve(raceFolder) : (logDir ? resolve(logDir) : null);
      const safe = allowedBase ? absLog.startsWith(allowedBase + sep) : !hosted();
      if (safe) {
        try { fd = openSync(absLog, 'r'); } catch { fd = null; }
      }
    }
    if (fd === null) refuse('nolog', `No log file ${logName}`, { 'file-size': 0 });
    try {
      const reply: { 'log-file-name'?: string; 'file-data'?: string; 'file-size': number } = { 'file-size': fstatSync(fd).size };
      if (!settingsLocked(session.configdir)) reply['log-file-name'] = logName;
      if (reply['file-size'] < seek) {
        reply['file-size'] = 0;
      } else if (reply['file-size'] > seek) {
        const buf = Buffer.alloc(reply['file-size'] - seek);
        readSync(fd, buf, 0, buf.length, seek);
        reply['file-data'] = buf.toString('utf8');
      }
      return reply;
    } finally {
      closeSync(fd);
    }
  },
});

/** What the Timer Test page shows: the heat, the timer's state, and the test results. */
export const pollTimerTest = query({
  name: 'poll.timer.test',
  permission: TIMER,
  input: {},
  async run({ db, settings }) {
    return {
      'current-heat': await jsonCurrentHeat(db, await getRunningRound(db, settings)),
      'timer-state': await jsonTimerState(db, settings),
      'timer-details': jsonTimerDetails(settings),
      tt: await timerTestRecordedResults(db),
    };
  },
});

export const timerControlCalls = [
  timerAssignDevice, timerAssignPort, timerAssignFlag, timerRemoteStart, timerTest, timerSettings, timerLog, pollTimerTest,
] as const;
