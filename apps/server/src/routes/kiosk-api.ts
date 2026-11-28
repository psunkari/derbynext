// JSON for the kiosk screens (/kiosk): what each screen should show, and the
// data its displays need. Kiosks are unattended screens, so like the kiosk page
// these need no sign-in.

import { Permission } from '../session/permissions.ts';
import { currentRace, racePath } from '../http/race-context.ts';
import type { AppContext } from '../app-context.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { deviceKioskAddress } from '../accounts/race-access.ts';
import { hosted } from '../db/race-db.ts';
import { kioskPage, madlibString, pairingCode } from '../domain/kiosks.ts';
import { Photos } from '../domain/photos.ts';
import { familyCodesOn, signupOpen } from '../domain/families.ts';
import { publicPhones } from '../domain/phones.ts';
import { signupToken } from './signup.ts';
import {
  FULL_NAME, finishtimeFormat, formatFinishTime, getRunningRound, jsonCurrentRacers, mangledName,
} from '../domain/racing.ts';
import { TimerState } from '../domain/timer.ts';
import { loadSession, openSessionDatabase } from '../http/middleware.ts';
import { sendJson } from '../http/router.ts';
import type { HttpContext, Router } from '../http/router.ts';
import { currentAward } from './awards.ts';

/** Scale speed: a 7-inch car scaled up 25x, in miles per hour. */
const FPS_TO_SCALE_MPH = 3600 * 25 / 5280;

export interface KioskLane {
  lane: number;
  racerid: number | null;
  carNumber: number | string | null;
  name: string;
  carName: string;
  subgroup: string | null;
  /** Formatted finish time, or '' before the heat is run */
  time: string;
  place: number | null;
  /** Scale MPH, formatted, or '' */
  speed: string;
}

export interface KioskHeat {
  roundid: number;
  round: number;
  heat: number;
  className: string;
  numberOfHeats: number;
  nowRacing: boolean;
  usePoints: boolean;
  /** Whether this is the heat being raced now */
  current: boolean;
  /** Whether every lane in it has a result */
  complete: boolean;
  laneCount: number;
  laneColors: string[];
  timerTrouble: boolean;
  /** The server is playing the timer */
  simulatedTimer: boolean;
  lanes: KioskLane[];
  /** The round's next heat (Up Next), or null after its last heat */
  next: KioskNextHeat | null;
}

export interface KioskNextHeat {
  heat: number;
  lanes: KioskLane[];
}

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/** A heat as kiosks show it: the current one, or the one asked for. */
export async function kioskHeat(db: TypedDb, settings: Settings,
  which: { roundid?: number; heat?: number }): Promise<KioskHeat> {
  const now = await getRunningRound(db, settings);
  const currentRound = Number(now.roundid ?? 0);
  const currentHeat = Number(now.heat ?? 0);
  const roundid = which.roundid ?? currentRound;
  const heat = which.heat ?? currentHeat;
  const fmt = finishtimeFormat(settings);
  const trackLength = Number(settings.string('track-length', '40')) || 0;

  const nameStyle = settings.integer('name-style', FULL_NAME);
  const lanesOf = async (h: number): Promise<KioskLane[]> => (await jsonCurrentRacers(db, settings, { ...now, roundid, heat: h }, nameStyle)).map((r) => {
    const t = Number.parseFloat(text(r.finishtime));
    const place = r.finishplace === '' || r.finishplace === null || r.finishplace === undefined ? null : Number(r.finishplace);
    return {
      lane: Number(r.lane),
      racerid: r.racerid === undefined ? null : Number(r.racerid),
      carNumber: (r.carnumber as number | string | null) ?? null,
      name: text(r.name),
      carName: text(r.carname),
      subgroup: r.subgroup === undefined ? null : text(r.subgroup),
      time: text(r.finishtime),
      place,
      speed: Number.isFinite(t) && t > 0 && trackLength > 0 ? formatFinishTime('%4.1f', (trackLength / t) * FPS_TO_SCALE_MPH) : '',
    };
  });
  const lanes = await lanesOf(heat);
  // Up Next: the round's next heat that's in the schedule
  const nextHeat = await db.value<number>('SELECT MIN(heat) FROM RaceChart WHERE roundid = :roundid AND heat > :heat', { roundid, heat });
  const next = nextHeat ? { heat: Number(nextHeat), lanes: await lanesOf(Number(nextHeat)) } : null;
  const round = await db.one<{ round: number; class: string | null }>(
    'SELECT round, class FROM Rounds LEFT JOIN Classes ON Rounds.classid = Classes.classid WHERE roundid = :roundid',
    { roundid },
  );
  return {
    roundid,
    round: Number(round?.round ?? 0),
    heat,
    className: text(round?.class),
    numberOfHeats: await db.value<number>('SELECT MAX(heat) FROM RaceChart WHERE roundid = :roundid', { roundid }) ?? 0,
    nowRacing: Boolean(now.now_racing),
    usePoints: settings.boolean('use-points'),
    current: roundid === currentRound && heat === currentHeat,
    complete: lanes.length > 0 && lanes.every((l) => l.time !== '' || l.place !== null),
    laneCount: settings.laneCount(),
    laneColors: settings.laneColors(),
    timerTrouble: settings.boolean('warn-no-timer', true) && (await TimerState.load(db, settings)).troubled(),
    simulatedTimer: settings.boolean('simulated-timer'),
    lanes,
    next: next && next.lanes.length > 0 ? next : null,
  };
}

/** Racers not yet checked in, by group, optionally only some groups. */
export async function notCheckedIn(db: TypedDb, classids: number[] | null): Promise<{ group: string; names: string[] }[]> {
  const filter = classids && classids.length > 0
    ? ` AND RegistrationInfo.classid IN (${classids.map((_, i) => `:c${i}`).join(',')})` : '';
  const params = Object.fromEntries((classids ?? []).map((c, i) => [`c${i}`, c]));
  const rows = await db.all<{ class: string; classid: number; lastname: string; firstname: string }>(
    'SELECT class, Classes.classid, lastname, firstname FROM RegistrationInfo'
    + ' INNER JOIN Classes ON RegistrationInfo.classid = Classes.classid'
    + ` WHERE passedinspection = 0${filter} ORDER BY Classes.sortorder, class, lastname, firstname`,
    params,
  );
  const groups: { group: string; names: string[] }[] = [];
  let prev: number | null = null;
  for (const r of rows) {
    if (r.classid !== prev) {
      groups.push({ group: r.class, names: [] });
      prev = r.classid;
    }
    groups[groups.length - 1].names.push(`${r.firstname} ${r.lastname}`);
  }
  return groups;
}

function parseIds(raw: string | null): number[] | null {
  if (raw === null || raw.trim() === '') return null;
  const ids = raw.split(',').map((s) => Number.parseInt(s, 10));
  return ids.every(Number.isInteger) ? ids : null;
}

function parseParameters(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text === '' ? '{}' : text);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Page names use the server's path separator; screens always see '/'. */
const slashes = (page: string): string => page.replaceAll('\\', '/');

export function registerKioskApi(router: Router, app: AppContext): void {
  const withDb = async (req: HttpContext['req'], res: HttpContext['res']) => {
    const { session, setCookies } = await loadSession(app, req);
    if (hosted() && (session.permissions & (Permission.PresentAwards | Permission.ViewRaceResults)) === 0) {
      sendJson(res, 403, { error: 'forbidden', message: 'Pair this display or sign in to view kiosk data.' });
      return null;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return null;
    }
    const headers: Record<string, string | string[]> = { 'cache-control': 'no-store' };
    if (setCookies.length) headers['set-cookie'] = setCookies;
    return { session, headers, ...dbCtx };
  };

  // What this screen should show; also how the dashboard knows it's still there.
  router.get('/api/kiosk/assignment', async ({ req, res, url }) => {
    const ctx = await withDb(req, res);
    if (!ctx) return;
    const address = url.searchParams.get('address') ?? '';
    if (address === '') {
      sendJson(res, 400, { error: 'invalid-input', message: 'Expected ?address=.' }, ctx.headers);
      return;
    }
    // Hosted, only a paired display (as itself) or someone who may present awards adds a screen
    if (hosted() && currentRace() && !(ctx.session.permissions & Permission.PresentAwards)
      && !(ctx.session.device?.kind === 'display' && address === deviceKioskAddress(ctx.session.device))) {
      sendJson(res, 403, { error: 'not-paired', message: 'Pair this screen first.' }, ctx.headers);
      return;
    }
    const assigned = await kioskPage(ctx.db, address);
    sendJson(res, 200, {
      address,
      name: assigned.name ?? '',
      madlib: madlibString(address),
      code: pairingCode(address),
      page: slashes(String(assigned.page)),
      parameters: parseParameters(String(assigned.parameters ?? '')),
      reload: assigned.reload,
    }, ctx.headers);
  });

  router.get('/api/kiosk/heat', async ({ req, res, url }) => {
    const ctx = await withDb(req, res);
    if (!ctx) return;
    const q = url.searchParams;
    const num = (k: string): number | undefined => {
      const v = Number.parseInt(q.get(k) ?? '', 10);
      return Number.isInteger(v) ? v : undefined;
    };
    sendJson(res, 200, await kioskHeat(ctx.db, ctx.settings,
      { roundid: num('roundid'), heat: num('heat') }), ctx.headers);
  });

  router.get('/api/kiosk/award', async ({ req, res }) => {
    const ctx = await withDb(req, res);
    if (!ctx) return;
    const award = await currentAward(ctx.db, ctx.settings, ctx.session.cwd) ?? null;
    const seesUnrevealed = (ctx.session.permissions & (Permission.ViewAwards | Permission.Judging | Permission.EditAwards | Permission.PresentAwards)) !== 0;
    if (award && !award.reveal && !seesUnrevealed) {
      for (const k of ['recipient', 'carnumber', 'carname', 'subgroup', 'headphoto', 'carphoto']) delete award[k];
    }
    sendJson(res, 200, { current: award }, ctx.headers);
  });

  // The photo gallery for breaks: cars with photos, and racers' own photos only when the display asks
  router.get('/api/kiosk/gallery', async ({ req, res, url }) => {
    const ctx = await withDb(req, res);
    if (!ctx) return;
    const withRacers = url.searchParams.get('racers') === '1';
    const photos = await Photos.load(ctx.db, ctx.session.cwd);
    const car = photos.car().lookupOrAny('cropped')!;
    const head = photos.head().lookupOrAny('cropped')!;
    const nameStyle = ctx.settings.integer('name-style', FULL_NAME);
    const rows = await ctx.db.all<Record<string, unknown>>(
      'SELECT racerid, carnumber, carname, firstname, lastname, imagefile, carphoto, class'
      + ' FROM RegistrationInfo JOIN Classes USING (classid)'
      + " WHERE (carphoto IS NOT NULL AND carphoto <> '')" + (withRacers ? " OR (imagefile IS NOT NULL AND imagefile <> '')" : '')
      + ' ORDER BY carnumber');
    sendJson(res, 200, {
      photos: rows.map((r) => ({
        carnumber: r.carnumber ?? '',
        name: mangledName(r as { firstname: string | null; lastname: string | null }, nameStyle),
        carname: String(r.carname ?? ''),
        group: String(r.class ?? ''),
        car: r.carphoto ? '/' + car.urlForRow(r) : '',
        racer: withRacers && r.imagefile ? '/' + head.urlForRow(r) : '',
      })),
    }, ctx.headers);
  });

  // The Welcome screen shows the family sign-up link's QR code while sign-up is open
  router.get('/api/kiosk/welcome', async ({ req, res }) => {
    const ctx = await withDb(req, res);
    if (!ctx) return;
    // While sign-up is open, the link to sign up; after that, if the race uses
    // family codes, the page where a check-in card's code brings up a family's racers
    const open = signupOpen(ctx.settings);
    const signup = open ? racePath(`/signup?tok=${await signupToken(ctx.settings)}`) : familyCodesOn(ctx.settings) ? racePath('/signup') : null;
    // phones: whether screens may show QR codes for families and the audience at all
    sendJson(res, 200, { signup, open, phones: publicPhones(ctx.settings) }, ctx.headers);
  });

  router.get('/api/kiosk/check-in', async ({ req, res, url }) => {
    const ctx = await withDb(req, res);
    if (!ctx) return;
    sendJson(res, 200, { groups: await notCheckedIn(ctx.db, parseIds(url.searchParams.get('classids'))) }, ctx.headers);
  });
}
