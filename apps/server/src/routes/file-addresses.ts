// Two addresses outside the API:
//   GET  /preferences   the race's set-up as a preferences file
//   POST /timer-log     timer software sending its log, when asked to (replies JSON)

import { currentRace, racePath } from '../http/race-context.ts';
import { appendFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { AppContext } from '../app-context.ts';
import { hosted } from '../db/race-db.ts';
import { dumpPreferences } from '../domain/preferences.ts';
import { setTimerLogFile } from '../domain/timer.ts';
import { hasPermission, loadSession, openSessionDatabase } from '../http/middleware.ts';
import { sendJson } from '../http/router.ts';
import type { Router } from '../http/router.ts';
import { Permission } from '../session/permissions.ts';

const MAX_LOG_POST = 8 * 1024 * 1024;

export function registerFileAddresses(router: Router, app: AppContext): void {
  const preferences: Parameters<Router['get']>[1] = async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    const headers: Record<string, string | string[]> = setCookies.length ? { 'set-cookie': setCookies } : {};
    // It includes the ballot password, so only for those who set the race up
    if (!hasPermission(session, Permission.SetUp)) {
      res.writeHead(302, { ...headers, location: `${racePath('/login')}?next=${encodeURIComponent(racePath('/setup'))}` });
      res.end();
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) return false;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: session.timezone }).format(new Date());
    res.writeHead(200, {
      ...headers,
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': 'attachment; filename="derbynext.pref"',
      'cache-control': 'private, max-age=0, must-revalidate',
    });
    res.end(await dumpPreferences(dbCtx.db, today));
  };
  router.get('/preferences', preferences);

  const timerLog: Parameters<Router['post']>[1] = async ({ req, res, readBody }) => {
    const { session } = await loadSession(app, req);
    if (!hasPermission(session, Permission.TimerMessage)) {
      sendJson(res, 403, { ok: false, code: 'notauthorized', message: 'Not authorized' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) return false;
    const body = await readBody(MAX_LOG_POST);
    let logFile = dbCtx.settings.string('timer-log', '');
    const raceFolder = currentRace()?.folder;
    const logDir = dbCtx.settings.string('logs-directory', '');
    const allowedBase = hosted() && raceFolder ? resolve(raceFolder) : (logDir ? resolve(logDir) : null);
    if (logFile === '' || (allowedBase && !resolve(logFile).startsWith(allowedBase + sep))) {
      logFile = await setTimerLogFile(dbCtx.settings);
    }
    if (allowedBase && !resolve(logFile).startsWith(allowedBase + sep)) {
      sendJson(res, 403, { ok: false, code: 'log-file', message: 'Timer log path is outside the race folder.' });
      return;
    }
    try {
      appendFileSync(logFile, body);
      sendJson(res, 200, { ok: true, bytes: body.length });
    } catch (err) {
      await setTimerLogFile(dbCtx.settings);  // a fresh log file next time
      sendJson(res, 409, { ok: false, code: 'log-file', message: `Can't open ${logFile}: ${(err as Error).message}` });
    }
  };
  router.post('/timer-log', timerLog);
}
