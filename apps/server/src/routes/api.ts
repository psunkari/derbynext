// Public typed JSON API routes (/api/*) returning real HTTP status codes
// and structured JSON payloads for the modernized TypeScript frontend.

import { hosted } from '../db/race-db.ts';
import { rolePasswordsHosted } from '../accounts/race-access.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import type { AppContext, SessionInfo } from '../app-context.ts';
import { allAwards, awardsForPresentation } from '../domain/awards.ts';
import { exportAll } from '../domain/export-workbook.ts';
import { resultsShared } from '../domain/families.ts';
import { exportResultsCsv, exportResultsPdf } from '../domain/results-export.ts';
import { captureLastHeatResults, getLastHeat, type LaneResult, writeHeatResults } from '../domain/heat-results.ts';
import { HistoryActionFormatter, HistoryOutput } from '../domain/legacy-history.ts';
import { firstEventTime, recentEvents } from '../domain/race-events.ts';
import { allKioskPages, allKiosks, allScenes, applyScene, markKioskForReload, maybeApplyRacingScene, nameKiosk, setKioskPage } from '../domain/kiosks.ts';
import { laneBias } from '../domain/lane-bias.ts';
import { getLiveRaceState } from '../domain/live-state.ts';
import { Photos } from '../domain/photos.ts';
import { checkRacerCap, insertNewRacer, parseBoolFlag, recordAction } from '../domain/racers.ts';
import {
  advanceHeat,
  finishtimeFormat,
  formatFinishTime,
  FULL_NAME,
  getRacingState,
  getRunningRound,
  jsonOndeck,
  mangledName,
  ordinal,
  type RacingContext,
  setCurrentHeat,
  setRacingState,
} from '../domain/racing.ts';
import { Replay } from '../domain/replay.ts';
import { assignMasterHeats, countOneBits, resultsExist, scheduleOneRound } from '../domain/schedule.ts';
import { StandingsOracle } from '../domain/standings.ts';
import { standingsCatalog, standingsChoicesForScenes } from '../domain/standings-table.ts';
import { TIMER_CONNECTED, TIMER_RUNNING, TIMER_STAGING, TimerState, hasRemoteStart } from '../domain/timer.ts';
import { localTimerStatus } from '../live/local-timer.ts';
import { realTimerConnectedRecently, simulatedTimerEnabled, simulatedTimerOptions } from '../live/simulated-timer.ts';
import { type DatabaseContext, hasPermission, loadSession, openSessionDatabase } from '../http/middleware.ts';
import { clientIp, rateLimiter, sendRateLimited } from '../http/rate-limit.ts';
import { BodyTooLargeError, sendJson } from '../http/router.ts';
import type { Router } from '../http/router.ts';
import type { ChangeFeed } from '../live/change-feed.ts';
import { verifyPasswordAsync } from '../session/password.ts';
import { Permission } from '../session/permissions.ts';

async function readJsonBody(readBody: () => Promise<Buffer>): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readBody();
    if (raw.length === 0) return {};
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return null;
  }
}

/** The Settings page's data, including the simulated timer's. */
function settingsPayload(db: TypedDb, settings: Settings, rounds: unknown): Record<string, unknown> {
  return {
    laneCount: settings.laneCount(),
    usePoints: settings.boolean('use-points'),
    dropSlowest: settings.integer('scoring', 0) === 1,
    useMasterSched: settings.boolean('use-master-sched'),
    trackLength: Number(settings.string('track-length', '40')) || 40,
    nameStyle: settings.integer('name-style', FULL_NAME),
    rounds,
    simulatedTimer: {
      enabled: simulatedTimerEnabled(settings),
      ...simulatedTimerOptions(settings),
      realTimerConnected: realTimerConnected(),
      offReason: settings.string('simulated-timer-off-reason', ''),
    },
    localTimer: localTimerStatus(settings),
  };
}

/** Timer software (not the simulation) has been in touch lately. */
function realTimerConnected(): boolean {
  return realTimerConnectedRecently();
}

/** The Kiosk Dashboard's data: screens, scenes (with what each gives which name), pages, and display settings' choices. */
/** A display's parameters, whether stored as JSON text or already parsed. */
function objectOf(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

async function kiosksPayload(db: TypedDb, settings: Settings, session: SessionInfo): Promise<Record<string, unknown>> {
  const pages = allKioskPages(session.cwd, session.configdir_raw);
  const brief = (page: string): string => pages.find((p) => p.full === page)?.brief ?? page;
  const rawPages = new Map((await db.all<{ address: string; page: string | null }>('SELECT address, page FROM Kiosks'))
    .map((r) => [r.address, r.page ?? '']));
  const parameters = (address: string): Record<string, unknown> => {
    const raw = (rawPages.get(address) ?? '').replace(/^!/, '');
    const at = raw.indexOf('#');
    if (at < 0) return {};
    try {
      const v: unknown = JSON.parse(raw.slice(at + 1));
      return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
    } catch {
      return {};
    }
  };
  return {
    currentScene: settings.string('current_scene', ''),
    kiosks: (await allKiosks(db)).map((k) => ({
      name: k.name, address: k.address, page: k.page, pageName: brief(k.page), age: k.age, reload: k.reload,
      parameters: parameters(k.address),
    })),
    scenes: (await allScenes(db)).map((s) => ({
      sceneid: s.sceneid,
      name: s.name,
      kiosks: s.kiosks.map((k) => ({ name: k.kiosk_name, page: k.page, pageName: brief(k.page), parameters: objectOf(k.parameters) })),
    })),
    // Names scenes use for screens: those in scenes, then those screens were given
    screenNames: [...new Set([
      ...(await db.all<{ kiosk_name: string }>("SELECT kiosk_name FROM SceneKiosk GROUP BY kiosk_name ORDER BY CASE kiosk_name WHEN 'Main' THEN '' ELSE kiosk_name END"))
        .map((r) => r.kiosk_name),
      ...(await allKiosks(db)).map((k) => k.name).filter((n): n is string => typeof n === 'string' && n !== '').sort(),
    ])],
    pages,
    // What the displays with settings can be set to
    choices: {
      standings: standingsChoicesForScenes(await StandingsOracle.load(db, settings), settings),
      classes: (await db.all<{ classid: number; class: string }>('SELECT classid, class FROM Classes ORDER BY sortorder, class'))
        .map((c) => ({ classid: c.classid, name: c.class })),
    },
  };
}

/** The formatter's HTML (bold names and the like) as the plain text the page shows. */
function plainText(markup: string): string {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };
  return markup
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => entities[e] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function registerApiRoutes(router: Router, app: AppContext, changes?: ChangeFeed): void {
  router.get('/api/auth/roles', async ({ res }) => {
    const env = await app.environment();
    sendJson(res, 200, {
      roles: env.roles.filter((r) => r.interactive && r.name !== '').map((r) => ({ name: r.name })),
    });
  });

  router.post('/api/auth/login', async ({ req, res, readBody }) => {
    const body = await readJsonBody(readBody);
    if (!body) {
      sendJson(res, 400, { error: 'invalid-json', message: 'Expected JSON object body.' });
      return;
    }
    const name = typeof body.name === 'string' ? body.name : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (name !== '' && hosted() && !rolePasswordsHosted()) {
      sendJson(res, 403, { error: 'hosted', message: 'Sign in with your account: role passwords are off here.' });
      return;
    }
    const env = await app.environment();
    const role = env.roles.find((r) => r.name === name);
    if (!role) {
      sendJson(res, 404, { error: 'unknown-role', message: 'Role not found.' });
      return;
    }
    if (!await verifyPasswordAsync(password, role.passwordHash)) {
      const lim = rateLimiter.allow('api-login-fail', clientIp(req), 25, 15 * 60_000);
      if (!lim.ok) {
        sendRateLimited(res, lim.retryAfterSec);
        return;
      }
      sendJson(res, 401, { error: 'invalid-credentials', message: 'Incorrect password.' });
      return;
    }
    const { info, setCookies } = await app.updateSession(req, req.headers.cookie, {
      rotateSession: name !== '',
      write: {
        permissions: role.permissions,
        ...(name === '' ? { setting_up: undefined } : {}),
        role: name === '' ? undefined : name,
      },
    });
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, { role: info.role, permissions: info.permissions }, headers);
  });

  router.post('/api/auth/logout', async ({ req, res }) => {
    const env = await app.environment();
    const anon = env.roles.find((r) => r.name === '');
    const { info, setCookies } = await app.updateSession(req, req.headers.cookie, {
      write: {
        permissions: anon ? anon.permissions : 0,
        setting_up: undefined,
        role: undefined,
      },
    });
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, { role: info.role, permissions: info.permissions }, headers);
  });

  router.get('/api/race/state', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (hosted() && (session.permissions & (Permission.ViewRaceResults | Permission.PresentAwards | Permission.TimerMessage)) === 0) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await getLiveRaceState(dbCtx.db, dbCtx.settings), headers);
  });

  router.get('/api/racers', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    const allowed = hasPermission(session, Permission.CheckInRacers) || (!hosted() && hasPermission(session, Permission.ViewRaceResults));
    if (!allowed) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const rows = await dbCtx.db.all<Record<string, unknown>>(
      'SELECT r.racerid, r.firstname, r.lastname, r.carnumber, r.carname, r.passedinspection, r.exclude,'
      + ' p.name AS partition, c.class AS class_name, rk.rank AS rank_name'
      + ' FROM RegistrationInfo r'
      + ' INNER JOIN Partitions p ON r.partitionid = p.partitionid'
      + ' INNER JOIN Classes c ON r.classid = c.classid'
      + ' INNER JOIN Ranks rk ON r.rankid = rk.rankid'
      + ' ORDER BY r.lastname, r.firstname',
    );
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      {
        racers: rows.map((r) => ({
          racerid: Number(r.racerid),
          firstname: String(r.firstname ?? ''),
          lastname: String(r.lastname ?? ''),
          carnumber: r.carnumber ?? null,
          carname: String(r.carname ?? ''),
          partition: String(r.partition ?? ''),
          className: String(r.class_name ?? ''),
          rankName: String(r.rank_name ?? ''),
          passed: parseBoolFlag(r.passedinspection),
          exclude: parseBoolFlag(r.exclude),
        })),
      },
      headers,
    );
  });

  router.post('/api/racers', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.RegisterNewRacer) && !hasPermission(session, Permission.CheckInRacers)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to add racers.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body) {
      sendJson(res, 400, { error: 'invalid-json', message: 'Expected JSON object body.' });
      return;
    }
    const firstname = typeof body.firstname === 'string' ? body.firstname.trim() : '';
    const lastname = typeof body.lastname === 'string' ? body.lastname.trim() : '';
    if (!firstname || !lastname) {
      sendJson(res, 400, { error: 'invalid-input', message: 'First name and last name are required.' });
      return;
    }
    const carnumber = typeof body.carnumber === 'number' && Number.isFinite(body.carnumber) ? Math.floor(body.carnumber) : undefined;
    const carname = typeof body.carname === 'string' ? body.carname.trim() : '';
    const partition = typeof body.partition === 'string' ? body.partition.trim() : '';
    await checkRacerCap(dbCtx.db);
    await recordAction(dbCtx.db, {
      action: 'racer.add', firstname, lastname, carno: carnumber ?? '', carname, ...(partition ? { partition } : {}),
    });
    const racerid = await insertNewRacer(
      dbCtx.db,
      {
        firstname,
        lastname,
        ...(carnumber !== undefined ? { carnumber } : {}),
        carname,
        ...(partition ? { partition } : {}),
        exclude: false,
      },
      () => {},
    );
    changes?.publish('racer.add');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 201, { racerid }, headers);
  });

  router.post('/api/checkin', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.CheckInRacers)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to check in racers.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body || typeof body.racerid !== 'number') {
      sendJson(res, 400, { error: 'invalid-input', message: 'Expected numeric racerid.' });
      return;
    }
    const passed = body.passed !== false;
    if (!passed && !hasPermission(session, Permission.RevertCheckIn)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to revert check-in.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const raced = await dbCtx.db.value<number>(
      'SELECT COUNT(*) FROM RaceChart WHERE racerid = :racerid AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)',
      { racerid: body.racerid },
    ) ?? 0;
    if (raced > 0) {
      sendJson(res, 409, { error: 'already-scheduled', message: 'Schedule data already exists for this racer.' });
      return;
    }
    await recordAction(dbCtx.db, { action: 'racer.pass', racer: body.racerid, value: passed ? 1 : 0 });
    await dbCtx.db.run(
      `UPDATE RegistrationInfo SET PassedInspection = :passed, checkin_time = ${Math.floor(Date.now())} WHERE RacerID = :racerid`,
      { passed: passed ? 1 : 0, racerid: body.racerid },
    );
    changes?.publish('racer.pass');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, { racerid: body.racerid, passed }, headers);
  });

  router.post('/api/race/select', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ControlRace)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to control racing.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body) {
      sendJson(res, 400, { error: 'invalid-json', message: 'Expected JSON object body.' });
      return;
    }
    const { db, settings } = dbCtx;
    const racing: RacingContext = {
      db,
      settings,
      replay: await Replay.load(db, session.homedir),
    };
    const hasRound = typeof body.roundid === 'number';
    const hasHeat = typeof body.heat === 'number' || body.heat === 'next' || body.heat === 'prev' || body.heat === 'first';
    await recordAction(db, {
      action: 'heat.select',
      ...(hasRound ? { roundid: body.roundid } : {}),
      ...(hasHeat ? { heat: body.heat } : {}),
      ...(typeof body.nowRacing === 'boolean' ? { now_racing: body.nowRacing ? 1 : 0 } : {}),
    });
    if (hasRound || hasHeat) {
      await setRacingState(racing, 0);
      const current = await getRunningRound(db, settings);
      let targetHeat: string | number | undefined = hasHeat ? (body.heat as string | number) : undefined;
      if (hasRound) {
        current.roundid = body.roundid as number;
        if (!hasHeat) targetHeat = 1;
      }
      if (!(await advanceHeat(racing, current, targetHeat, false))) {
        sendJson(res, 409, { error: 'cant-advance', message: 'Could not select the requested heat.' });
        return;
      }
    }
    if (typeof body.nowRacing === 'boolean') {
      if (await setRacingState(racing, body.nowRacing)) {
        if (body.nowRacing) await maybeApplyRacingScene(db);
      } else {
        await settings.set('refused-results', 0);
        sendJson(res, 409, {
          error: 'cant-race',
          message: 'To start racing mode, there must be a valid current heat without results.',
        });
        return;
      }
    }
    changes?.publish('heat.select');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await getLiveRaceState(db, settings), headers);
  });

  // Start the staged heat with the timer's automatic gate release, as the
  // classic console's Start Race button does (timer.remote-start).
  router.post('/api/race/start', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ControlRace)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to start heats.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    if (!hasRemoteStart(settings)) {
      sendJson(res, 409, {
        error: 'no-remote-start',
        message: 'The timer can’t start heats: no automatic gate release is connected.',
      });
      return;
    }
    await recordAction(db, { action: 'timer.remote-start' });
    await settings.set('remote-start-go', 1);
    changes?.publish('timer.remote-start');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await getLiveRaceState(db, settings), headers);
  });

  router.post('/api/race/rerun', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ControlRace)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to rerun heats.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = (await readJsonBody(readBody)) ?? {};
    const { db, settings } = dbCtx;
    const racing: RacingContext = {
      db,
      settings,
      replay: await Replay.load(db, session.homedir),
    };

    let roundid: string | number | null;
    let heat: string | number | null;
    if (body.heat === 'last') {
      const last = getLastHeat(settings);
      roundid = last[0] ?? null;
      heat = last[1] ?? null;
    } else {
      const current = await getRunningRound(db, settings);
      roundid = typeof current.roundid === 'string' || typeof current.roundid === 'number' ? current.roundid : null;
      heat = typeof current.heat === 'string' || typeof current.heat === 'number' ? current.heat : null;
    }

    const exists = (await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND heat = :heat', {
      roundid,
      heat,
    }) ?? 0) > 0;
    if (!exists) {
      sendJson(res, 404, { error: 'no-such-heat', message: 'No matching heat found to rerun.' });
      return;
    }

    await recordAction(db, { action: 'heat.rerun', heat: body.heat === 'last' ? 'last' : 'current' });
    await setRacingState(racing, 0);
    await racing.replay.cancel();
    await setCurrentHeat(db, settings, roundid ?? '', heat ?? '');
    await racing.replay.start(await getRunningRound(db, settings));
    await captureLastHeatResults(db, settings, roundid ?? '', heat ?? '');
    await db.run(
      'UPDATE RaceChart SET finishtime = NULL, finishplace = NULL, completed = NULL WHERE roundid = :roundid AND heat = :heat',
      { roundid, heat },
    );
    if (await setRacingState(racing, 1)) {
      await maybeApplyRacingScene(db);
      const ts = await TimerState.load(db, settings);
      if (ts.is(TIMER_STAGING) || ts.is(TIMER_RUNNING)) {
        ts.toState(TIMER_CONNECTED);
        await ts.write(false);
      }
    }
    changes?.publish('heat.rerun');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await getLiveRaceState(db, settings), headers);
  });

  router.post('/api/race/results', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    // The finish-line phone (no timer) has the timer's permission: it is the timer.
    if (!hasPermission(session, Permission.ControlRace) && !hasPermission(session, Permission.TimerMessage)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to record heat results.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body || !Array.isArray(body.lanes)) {
      sendJson(res, 400, { error: 'invalid-input', message: 'Expected { lanes: [...] }.' });
      return;
    }
    const { db, settings } = dbCtx;
    const nlanes = settings.laneCount();
    const results: LaneResult[] = Array.from({ length: nlanes }, () => ({}));
    for (const item of body.lanes) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { lane?: unknown; time?: unknown; place?: unknown };
      const lane = Number(entry.lane);
      if (lane >= 1 && lane <= nlanes) {
        if (entry.time !== undefined && entry.time !== null && String(entry.time).trim() !== '') {
          const rawTime = String(entry.time).trim();
          const numTime = Number(rawTime);
          if (!Number.isFinite(numTime) || numTime < 0) {
            sendJson(res, 400, { error: 'invalid-input', message: `Invalid finish time for lane ${lane}.` });
            return;
          }
          results[lane - 1].time = rawTime;
        }
        if (entry.place !== undefined && entry.place !== null && String(entry.place).trim() !== '') {
          const rawPlace = String(entry.place).trim();
          const numPlace = Number(rawPlace);
          if (!Number.isInteger(numPlace) || numPlace < 0) {
            sendJson(res, 400, { error: 'invalid-input', message: `Invalid finish place for lane ${lane}.` });
            return;
          }
          results[lane - 1].place = rawPlace;
        }
      }
    }
    const posted = new Map<string, string>();
    if (body.roundid !== undefined && body.roundid !== null && String(body.roundid).trim() !== '') {
      posted.set('roundid', String(body.roundid).trim());
    }
    if (body.heat !== undefined && body.heat !== null && String(body.heat).trim() !== '') {
      posted.set('heat', String(body.heat).trim());
    }
    const logged: Record<string, unknown> = { action: 'result.write' };
    results.forEach((r, i) => {
      if (r.time !== undefined) logged[`lane${i + 1}`] = r.time;
    });
    results.forEach((r, i) => {
      if (r.place !== undefined) logged[`place${i + 1}`] = r.place;
    });

    let refuseCode = 'write-failed';
    let refuseMsg = 'Could not write results for current heat.';
    const ok = await db.transaction(async () => {
      await recordAction(db, logged);
      const wrote = await writeHeatResults(db, settings, posted, results, (code, msg) => {
        refuseCode = code;
        refuseMsg = msg;
      });
      if (!wrote) return false;
      const racing: RacingContext = {
        db,
        settings,
        replay: await Replay.load(db, session.homedir),
      };
      const current = await getRunningRound(db, settings);
      if (getRacingState(settings)) await advanceHeat(racing, current, 'next', false);
      return true;
    });
    if (!ok) {
      sendJson(res, 409, { error: refuseCode, message: refuseMsg });
      return;
    }
    changes?.publish('result.write');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await getLiveRaceState(db, settings), headers);
  });

  router.get('/api/ondeck', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (hosted() && (session.permissions & (Permission.ViewRaceResults | Permission.PresentAwards)) === 0) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    const now = await getRunningRound(db, settings);
    const ondeck = await jsonOndeck(db, settings, now, await Photos.load(db, session.cwd));
    // The legacy feed marks results with a leading 'z' (for sorting in
    // js/ondeck.js) and names heat+1 as next even past a round's end.
    const chart: Record<string, unknown>[] = ((ondeck.chart ?? []) as Record<string, unknown>[]).map((entry) => ({
      ...entry,
      result: typeof entry['result'] === 'string' ? entry['result'].replace(/^z/, '') : entry['result'],
    }));
    const proposed = ondeck.next as { roundid: number; heat: number } | undefined;
    const next = proposed && chart.some((e) => Number(e['roundid']) === Number(proposed.roundid)
      && Number(e['heat']) === Number(proposed.heat)) ? proposed : null;
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, { next, chart, laneCount: settings.laneCount() }, headers);
  });

  router.get('/api/standings', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ViewRaceResults)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to view standings.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    const oracle = await StandingsOracle.load(db, settings);
    const catalog = standingsCatalog(oracle, settings);
    const nameStyle = settings.integer('name-style', FULL_NAME);
    const timeFormat = finishtimeFormat(settings);
    const rows = oracle.resultSummary.map((row) => {
      const places: Record<string, string | number> = {};
      if (row.outcome) {
        for (const [k, v] of row.outcome) places[k] = v;
      }
      const fmtVal = (v: number | null): string => {
        if (v === null) return '';
        return oracle.usePoints ? (ordinal(v) ?? String(v)) : formatFinishTime(timeFormat, v);
      };
      return {
        racerid: row.racerid,
        roundid: row.roundid,
        classid: row.classid,
        rankid: row.rankid,
        carnumber: row.carnumber,
        name: mangledName(row, nameStyle),
        carname: row.carname ?? '',
        className: row.class,
        rankName: row.rank,
        heats: row.base,
        avg: oracle.usePoints ? String(row.avg ?? '') : (row.avg === null ? '' : formatFinishTime(timeFormat, row.avg)),
        best: fmtVal(row.best),
        worst: fmtVal(row.worst),
        places,
      };
    });
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    // For kiosks told to show a group's or subgroup's standings by id
    const classKeys = Object.fromEntries(oracle.classseq.map((c) => [String(c), oracle.classKey(c)]));
    const rankKeys = Object.fromEntries(oracle.rankseq.map((r) => [String(r), oracle.rankKey(r)]));
    sendJson(res, 200, { usePoints: oracle.usePoints, catalog, rows, classKeys, rankKeys }, headers);
  });

  router.get('/api/settings', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.SetUp)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to view settings.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    const state = await getLiveRaceState(db, settings);
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      settingsPayload(db, settings, state.rounds),
      headers,
    );
  });

  router.post('/api/settings', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.SetUp)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to change settings.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body) {
      sendJson(res, 400, { error: 'invalid-json', message: 'Expected JSON object body.' });
      return;
    }
    const { db, settings } = dbCtx;
    const written: Record<string, unknown> = { action: 'settings.write' };
    if (typeof body.laneCount === 'number') written['n-lanes'] = body.laneCount;
    if (typeof body.usePoints === 'boolean') written['use-points'] = body.usePoints ? 1 : 0;
    if (typeof body.dropSlowest === 'boolean') written['scoring'] = body.dropSlowest ? 1 : 0;
    if (typeof body.useMasterSched === 'boolean') written['use-master-sched'] = body.useMasterSched ? 1 : 0;
    if (typeof body.trackLength === 'number') written['track-length'] = body.trackLength;
    if (typeof body.nameStyle === 'number') written['name-style'] = body.nameStyle;
    if (Object.keys(written).length > 1) await recordAction(db, written);
    if (typeof body.laneCount === 'number' && body.laneCount >= 1 && body.laneCount <= 12) {
      await settings.set('lane_count', Math.floor(body.laneCount));
    }
    if (typeof body.usePoints === 'boolean') await settings.set('use-points', body.usePoints ? 1 : 0);
    if (typeof body.dropSlowest === 'boolean') await settings.set('scoring', body.dropSlowest ? 1 : 0);
    if (typeof body.useMasterSched === 'boolean') await settings.set('use-master-sched', body.useMasterSched ? 1 : 0);
    if (typeof body.trackLength === 'number' && body.trackLength > 0) await settings.set('track-length', body.trackLength);
    if (typeof body.nameStyle === 'number') await settings.set('name-style', body.nameStyle);

    const local = body.localTimer;
    if (local !== null && typeof local === 'object' && !Array.isArray(local)) {
      const l = local as Record<string, unknown>;
      if (typeof l['port'] === 'string') await settings.set('local-timer-port', l['port']);
      if (typeof l['model'] === 'string') await settings.set('local-timer-model', l['model']);
      if (typeof l['enabled'] === 'boolean') {
        await recordAction(db, { action: 'settings.write', 'local-timer': l['enabled'] ? 1 : 0 });
        await settings.set('local-timer', l['enabled'] ? 1 : 0);
        if (l['enabled'] && simulatedTimerEnabled(settings)) {
          // One timer at a time: the real one wins
          await settings.set('simulated-timer', 0);
          await settings.set('simulated-timer-off-reason', 'Turned off because the timer on this computer was switched on.');
        }
      }
    }

    const sim = body.simulatedTimer;
    if (sim !== null && typeof sim === 'object' && !Array.isArray(sim)) {
      const s = sim as Record<string, unknown>;
      if (s['enabled'] === true && !simulatedTimerEnabled(settings) && realTimerConnected()) {
        sendJson(res, 409, {
          error: 'real-timer',
          message: 'A real timer is connected. Disconnect it before turning on the simulated timer.',
        });
        return;
      }
      const current = simulatedTimerOptions(settings);
      const next = { ...current };
      for (const key of ['start', 'delay', 'minTime', 'maxTime', 'dnfRate', 'tieRate'] as const) {
        if (s[key] !== undefined) (next as Record<string, unknown>)[key] = s[key];
      }
      await settings.set('simulated-timer-options', JSON.stringify(next));
      if (typeof s['enabled'] === 'boolean') {
        await recordAction(db, { action: 'settings.write', 'simulated-timer': s['enabled'] ? 1 : 0 });
        await settings.set('simulated-timer', s['enabled'] ? 1 : 0);
        await settings.set('simulated-timer-off-reason', '');
      }
    }

    changes?.publish('settings.write');
    const state = await getLiveRaceState(db, settings);
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      settingsPayload(db, settings, state.rounds),
      headers,
    );
  });

  router.post('/api/schedule/generate', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ControlRace)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to generate schedules.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body || typeof body.roundid !== 'number') {
      sendJson(res, 400, { error: 'invalid-input', message: 'Expected numeric roundid.' });
      return;
    }
    const { db, settings } = dbCtx;
    const nlanes = settings.integer('lane_count', 0) - countOneBits(settings.integer('unused-lane-mask', 0));
    if (nlanes <= 0) {
      sendJson(res, 409, { error: 'nlanes', message: "Number of lanes hasn't been determined." });
      return;
    }
    if (await resultsExist(db, body.roundid)) {
      sendJson(res, 409, { error: 'results-exist', message: 'Race results already exist for this round.' });
      return;
    }
    const timesPerLane = typeof body.timesPerLane === 'number' && body.timesPerLane >= 1 ? Math.floor(body.timesPerLane) : 1;
    await recordAction(db, { action: 'schedule.generate', roundid: body.roundid, n_times_per_lane: timesPerLane });
    if (!await scheduleOneRound(db, settings, body.roundid, nlanes, timesPerLane, { set: () => {}, failure: () => {} })) {
      sendJson(res, 409, { error: 'too-few-racers', message: 'At least two checked-in racers are needed to generate a schedule.' });
      return;
    }
    await assignMasterHeats(db);
    if (settings.boolean('use-master-sched')) {
      const racing: RacingContext = {
        db,
        settings,
        replay: await Replay.load(db, session.homedir),
      };
      await advanceHeat(racing, await getRunningRound(db, settings), 'next-up', false);
    }
    changes?.publish('schedule.generate');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await getLiveRaceState(db, settings), headers);
  });

  router.post('/api/schedule/unschedule', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ControlRace)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to unschedule rounds.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body || typeof body.roundid !== 'number') {
      sendJson(res, 400, { error: 'invalid-input', message: 'Expected numeric roundid.' });
      return;
    }
    const { db, settings } = dbCtx;
    if (await resultsExist(db, body.roundid)) {
      sendJson(res, 409, { error: 'results-exist', message: 'Cannot unschedule a round that already has race results.' });
      return;
    }
    const now = await getRunningRound(db, settings);
    const racing: RacingContext = {
      db,
      settings,
      replay: await Replay.load(db, session.homedir),
    };
    await recordAction(db, { action: 'schedule.unschedule', roundid: body.roundid });
    await db.run('DELETE FROM RaceChart WHERE roundid = :roundid', { roundid: body.roundid });
    await assignMasterHeats(db);
    if (now.roundid !== null && now.roundid !== undefined && Number(body.roundid) === Number(now.roundid)) {
      await setRacingState(racing, 0);
      await settings.set('RoundID', -1);
      await settings.set('Heat', -1);
      await recordAction(db, { action: 'heat.*advance', roundid: -1, heat: -1 });
      await settings.set('ClassID', -1);
    }
    if (settings.boolean('use-master-sched')) {
      await advanceHeat(racing, await getRunningRound(db, settings), 'next-up', false);
    }
    changes?.publish('schedule.unschedule');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await getLiveRaceState(db, settings), headers);
  });

  router.get('/api/kiosks', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.PresentAwards)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to manage kiosks.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      await kiosksPayload(db, settings, session),
      headers,
    );
  });

  router.post('/api/kiosks/assign', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ControlRace)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to assign kiosks.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body) {
      sendJson(res, 400, { error: 'invalid-json', message: 'Expected JSON object body.' });
      return;
    }
    const { db, settings } = dbCtx;
    await recordAction(db, typeof body.sceneid === 'number' ? { action: 'scene.apply', sceneid: body.sceneid } : { action: 'kiosk.assign', ...body });
    if (typeof body.sceneid === 'number') {
      await applyScene(db, body.sceneid);
    } else if (typeof body.address === 'string') {
      if (typeof body.page === 'string' || (body.params !== null && typeof body.params === 'object')) {
        // A display's settings ride along after '#'
        const current = await db.value<string>('SELECT page FROM Kiosks WHERE address = :address', { address: body.address }) ?? '';
        const base = typeof body.page === 'string' ? body.page : current.replace(/^!/, '').split('#')[0];
        const params = body.params !== null && typeof body.params === 'object' && Object.keys(body.params).length > 0
          ? `#${JSON.stringify(body.params)}` : '';
        await setKioskPage(db, settings, body.address, base + params);
      }
      if (typeof body.name === 'string') await nameKiosk(db, settings, body.address, body.name.trim().slice(0, 200));
      if (body.reload === true) await markKioskForReload(db, body.address);
    }
    changes?.publish('kiosk.assign');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      await kiosksPayload(db, settings, session),
      headers,
    );
  });

  router.get('/api/history', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.CheckInRacers)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to view race history.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    const bias = await laneBias(db, settings);
    const LIMIT = 100;
    // DerbyNext's own events, newest first
    const events: Array<{ received: string; heat: string; text: string }> = (await recentEvents(db, LIMIT))
      .map((e) => ({ received: e.at, heat: e.heat, text: e.text }));
    // A race that began in DerbyNet: its earlier history, from DerbyNet's log
    if (events.length < LIMIT) {
      const since = await firstEventTime(db);
      const formatter = new HistoryActionFormatter(new HistoryOutput(false));
      const earlier: typeof events = [];
      for (const action of await db.all<{ request: string | null; received: string | null }>(
        'SELECT request, received FROM ActionHistory' + (since ? ' WHERE received < :since' : '') + ' ORDER BY received, historyid',
        since ? { since } : {},
      )) {
        formatter.setAction(String(action.request ?? ''));
        const heat = formatter.currentHeatString();
        const step = formatter.process();
        if (step) earlier.push({ received: String(action.received ?? ''), heat: plainText(heat), text: plainText(step) });
      }
      events.push(...earlier.slice(-(LIMIT - events.length)).reverse());
    }
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, { bias, events }, headers);
  });

  router.get('/api/awards', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ViewAwards) && !hasPermission(session, Permission.PresentAwards)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to view awards.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    const { awards } = await awardsForPresentation(db);
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      {
        currentKey: settings.string('current_award_key', ''),
        revealed: settings.boolean('reveal_current_award'),
        awards: awards.map((a) => ({
          awardkey: a.awardkey,
          awardname: a.awardname,
          awardtype: a.awardtype,
          class: 'class' in a ? (a.class ?? null) : null,
          rank: 'rank' in a ? (a.rank ?? null) : null,
          firstname: a.firstname ?? null,
          lastname: a.lastname ?? null,
          carnumber: a.carnumber ?? null,
          carname: a.carname ?? null,
        })),
      },
      headers,
    );
  });

  router.post('/api/awards/present', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.PresentAwards)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to present awards.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body) {
      sendJson(res, 400, { error: 'invalid-json', message: 'Expected JSON object body.' });
      return;
    }
    const { db, settings } = dbCtx;
    await recordAction(dbCtx.db, { action: 'award.present', ...body });
    if (typeof body.key === 'string') await settings.set('current_award_key', body.key);
    if (typeof body.reveal === 'boolean') await settings.set('reveal_current_award', body.reveal ? 1 : 0);

    changes?.publish('award.present');
    const { awards } = await awardsForPresentation(db);
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      {
        currentKey: settings.string('current_award_key', ''),
        revealed: settings.boolean('reveal_current_award'),
        awards: awards.map((a) => ({
          awardkey: a.awardkey,
          awardname: a.awardname,
          awardtype: a.awardtype,
          class: 'class' in a ? (a.class ?? null) : null,
          rank: 'rank' in a ? (a.rank ?? null) : null,
          firstname: a.firstname ?? null,
          lastname: a.lastname ?? null,
          carnumber: a.carnumber ?? null,
          carname: a.carname ?? null,
        })),
      },
      headers,
    );
  });

  router.get('/api/racer-results', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.ViewRaceResults)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to view racer results.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const { db, settings } = dbCtx;
    const nameStyle = settings.integer('name-style', FULL_NAME);
    const fmt = finishtimeFormat(settings);
    const racerRows = await db.all<{
      racerid: number;
      carnumber: number;
      firstname: string;
      lastname: string;
      carname: string | null;
      class: string;
    }>(
      'SELECT r.racerid, r.carnumber, r.firstname, r.lastname, r.carname, c.class'
      + ' FROM RegistrationInfo r INNER JOIN Classes c ON r.classid = c.classid'
      + ' ORDER BY r.carnumber, r.lastname, r.firstname',
    );
    const heatRows = await db.all<{
      racerid: number;
      round: number;
      class: string;
      heat: number;
      lane: number;
      finishtime: number | null;
      finishplace: number | null;
    }>(
      'SELECT rc.racerid, rnd.round, c.class, rc.heat, rc.lane, rc.finishtime, rc.finishplace'
      + ' FROM RaceChart rc'
      + ' INNER JOIN Rounds rnd ON rc.roundid = rnd.roundid'
      + ' INNER JOIN Classes c ON rnd.classid = c.classid'
      + ' ORDER BY rnd.round, rc.heat, rc.lane',
    );
    const heatsByRacer = new Map<
      number,
      Array<{ round: number; className: string; heat: number; lane: number; finishtime: string; finishplace: number | null }>
    >();
    for (const h of heatRows) {
      const list = heatsByRacer.get(h.racerid) ?? [];
      list.push({
        round: h.round,
        className: h.class,
        heat: h.heat,
        lane: h.lane,
        finishtime: h.finishtime !== null && h.finishtime !== 0 ? formatFinishTime(fmt, h.finishtime) : '',
        finishplace: h.finishplace,
      });
      heatsByRacer.set(h.racerid, list);
    }
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(
      res,
      200,
      {
        usePoints: settings.boolean('use-points'),
        racers: racerRows.map((r) => ({
          racerid: r.racerid,
          carnumber: r.carnumber,
          name: mangledName(r, nameStyle),
          carname: r.carname ?? '',
          className: r.class,
          heats: heatsByRacer.get(r.racerid) ?? [],
        })),
      },
      headers,
    );
  });

  async function buildJudgingPayload(db: DatabaseContext['db'], settings: DatabaseContext['settings']) {
    const nameStyle = settings.integer('name-style', FULL_NAME);
    const awards = (await allAwards(db, false)).map((a) => ({
      awardid: a.awardid,
      awardname: a.awardname,
      awardtype: a.awardtype,
      racerid: a.racerid ?? null,
      winnerName:
        a.racerid && (a.firstname || a.lastname)
          ? mangledName({ firstname: a.firstname ?? '', lastname: a.lastname ?? '' }, nameStyle)
          : null,
      carnumber: a.carnumber ?? null,
    }));
    const racers = (await db
      .all<{ racerid: number; carnumber: number; firstname: string; lastname: string; carname: string | null }>(
        'SELECT racerid, carnumber, firstname, lastname, carname FROM RegistrationInfo ORDER BY carnumber, lastname, firstname',
      ))
      .map((r) => ({
        racerid: r.racerid,
        carnumber: r.carnumber,
        name: mangledName(r, nameStyle),
        carname: r.carname ?? '',
      }));
    return { awards, racers };
  }

  router.get('/api/judging', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.Judging)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized for judging.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await buildJudgingPayload(dbCtx.db, dbCtx.settings), headers);
  });

  router.post('/api/judging/assign', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, Permission.Judging)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to assign awards.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const body = await readJsonBody(readBody);
    if (!body || typeof body.awardid !== 'number') {
      sendJson(res, 400, { error: 'invalid-input', message: 'Expected numeric awardid.' });
      return;
    }
    const racerid = typeof body.racerid === 'number' ? body.racerid : null;
    await recordAction(dbCtx.db, { action: 'award.winner', awardid: body.awardid, racerid: racerid ?? 0 });
    await dbCtx.db.run('UPDATE Awards SET racerid = :racerid WHERE awardid = :awardid', {
      awardid: body.awardid,
      racerid,
    });
    changes?.publish('award.winner');
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, await buildJudgingPayload(dbCtx.db, dbCtx.settings), headers);
  });

  router.get('/api/export', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    if (!hasPermission(session, hosted() ? Permission.CheckInRacers : Permission.ViewRaceResults)) {
      sendJson(res, 403, { error: 'forbidden', message: 'Not authorized to export results.' });
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return;
    }
    const workbook = await exportAll(dbCtx.db, { showRacerid: false });
    const sheets = workbook.map(([title, rows]) => ({
      key: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
      title,
      rows,
    }));
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    sendJson(res, 200, { sheets }, headers);
  });

  router.get('/api/results/export.csv', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    const headers: Record<string, string | string[]> = setCookies.length ? { 'set-cookie': setCookies } : {};
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' }, headers);
      return;
    }
    const canExport = hosted()
      ? hasPermission(session, Permission.CheckInRacers)
      : (hasPermission(session, Permission.ViewRaceResults) || resultsShared(dbCtx.settings));
    if (!canExport) {
      sendJson(res, 403, { error: 'forbidden', message: 'Results are not shared yet.' }, headers);
      return;
    }
    const csv = await exportResultsCsv(dbCtx.db);
    const body = Buffer.from(csv, 'utf8');
    res.writeHead(200, {
      ...headers,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="results.csv"',
      'content-length': String(body.length),
      'cache-control': 'no-store',
    });
    res.end(body);
  });

  router.get('/api/results/export.pdf', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    const headers: Record<string, string | string[]> = setCookies.length ? { 'set-cookie': setCookies } : {};
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' }, headers);
      return;
    }
    const canExport = hosted()
      ? hasPermission(session, Permission.CheckInRacers)
      : (hasPermission(session, Permission.ViewRaceResults) || resultsShared(dbCtx.settings));
    if (!canExport) {
      sendJson(res, 403, { error: 'forbidden', message: 'Results are not shared yet.' }, headers);
      return;
    }
    const pdf = await exportResultsPdf(dbCtx.db, dbCtx.settings);
    if (!pdf) {
      sendJson(res, 503, { error: 'unavailable', message: 'PDF export is not available on this server.' }, headers);
      return;
    }
    res.writeHead(200, {
      ...headers,
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="results.pdf"',
      'content-length': String(pdf.length),
      'cache-control': 'no-store',
    });
    res.end(pdf);
  });

}
