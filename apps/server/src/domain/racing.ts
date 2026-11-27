// Typed domain logic and repository for racing state, heat advancement,
// running round metadata, and display/schedule helpers.

import { autopilotOn, startAutopilot } from './autopilot.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { TIMER_TEST_ROUNDID, type RunningRound } from '../db/types.ts';
import { JsonFloat } from '../http/derbynet-json.ts';
import { activatePlaylistEntry, NO_JSON, performPlaylistAfterRound } from './playlist.ts';
import type { JsonSink, PlaylistHooks, PlaylistRow } from './playlist.ts';
import { useGroups, useSubgroups } from './groups.ts';
import { Photos, RENDER_CROPPED } from './photos.ts';
import type { PhotoRender } from './photos.ts';
import { recordAction } from './racers.ts';

export { TIMER_TEST_ROUNDID, type RunningRound };

export const FULL_NAME = 0;
export const FIRST_NAME_LAST_INITIAL = 1;

export interface ReplayHooks {
  start(current: RunningRound): Promise<unknown>;
  cancel(): Promise<unknown>;
}

export interface RacingContext {
  db: TypedDb;
  settings: Settings;
  replay: ReplayHooks;
  /**
   * json_out()/json_failure(): the reply being built. Absent for timer
   * messages, whose replies don't carry these (as in DerbyNet).
   */
  json?: JsonSink;
}

export interface NextHeat {
  roundid: RunningRound['roundid'];
  heat: RunningRound['heat'];
}

function isNumericValue(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.trim() !== '' && !Number.isNaN(Number(v));
  return false;
}

function toNumberOrZero(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return 0;
    const n = Number(t);
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  return 0;
}

export async function setCurrentHeat(
  db: TypedDb,
  settings: Settings,
  roundid: number | string,
  heat: number | string,
): Promise<void> {
  await settings.set('RoundID', roundid);
  await settings.set('Heat', heat);
  await recordAction(db, { action: 'heat.*advance', roundid, heat });
}

export async function getRunningRound(db: TypedDb, _settings?: Settings): Promise<RunningRound> {
  const config: RunningRound = {
    use_master_sched: 0,
    use_points: 0,
    now_racing: 0,
    class: '',
    roundid: -1,
  };
  for (const row of await db.all<{ itemkey: string; itemvalue: string | null }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid')) {
    const key = row.itemkey;
    const val = row.itemvalue ?? '';
    if (key === 'ClassID') config.classid = row.itemvalue;
    else if (key === 'RoundID') config.roundid = row.itemvalue;
    else if (key === 'Heat') config.heat = row.itemvalue;
    else if (key === 'use-master-sched') config.use_master_sched = val !== '' && val !== '0' ? 1 : 0;
    else if (key === 'use-points') config.use_points = val !== '' && val !== '0' ? 1 : 0;
    else if (key === 'NowRacingState') config.now_racing = val !== '' && val !== '0' ? 1 : 0;
  }

  if (Number(config.roundid) === TIMER_TEST_ROUNDID) {
    config.class = 'Timer Test';
    config.round = 1;
  } else if (
    config.roundid !== undefined
    && config.roundid !== null
    && config.roundid !== false
    && config.roundid !== ''
    && config.roundid !== '0'
    && config.roundid !== 0
  ) {
    const rs = await db.one<{ round: number; class: string }>(
      'SELECT round, class FROM Rounds INNER JOIN Classes'
      + ' ON Rounds.classid = Classes.classid'
      + ' WHERE roundid = :roundid AND Rounds.classid = :classid',
      // A blank ClassID matches no class (an integer column, on Postgres too)
      { roundid: config.roundid, classid: config.classid === '' ? null : config.classid ?? null },
    );
    if (rs) {
      config.class = rs.class;
      config.round = rs.round;
    }
  }
  return config;
}

function playlistHooks(ctx: RacingContext): PlaylistHooks {
  return {
    db: ctx.db,
    json: ctx.json ?? NO_JSON,
    setRacingState: (on) => setRacingState(ctx, on),
    advanceTo: async (r, heat) => {
      const current = await getRunningRound(ctx.db, ctx.settings);
      current.roundid = r;
      return advanceHeat(ctx, current, heat, true);
    },
  };
}

async function playlistAfterRound(ctx: RacingContext, roundid: RunningRound['roundid']): Promise<void> {
  if (roundid === undefined || roundid === null || roundid === false || roundid === '') return;
  // DerbyNext's autopilot goes on to the next group itself, waiting for a group still checking in
  if (autopilotOn(ctx.settings)) {
    await startAutopilot(ctx);
    return;
  }
  await performPlaylistAfterRound(playlistHooks(ctx), Number(roundid));
}

/** activate_playlist_entry(): make the entry's round current (building roster and schedule as needed). */
export function startPlaylistEntry(
  ctx: RacingContext,
  entry: PlaylistRow,
): Promise<boolean> {
  return activatePlaylistEntry(playlistHooks(ctx), entry);
}

export function getRacingState(settings: Settings): boolean {
  // PHP: read_raceinfo('NowRacingState', 0) != 0 (loose; note "" != 0 is true in PHP 8)
  const val = settings.get('NowRacingState');
  return val !== undefined && val !== '0';
}

export async function racingStateAllowed(
  db: TypedDb,
  current: { roundid?: RunningRound['roundid']; heat?: RunningRound['heat'] },
): Promise<boolean> {
  if (
    current.roundid === undefined
    || current.roundid === null
    || current.roundid === false
    || current.heat === undefined
    || current.heat === null
    || current.heat === false
  ) {
    return false;
  }
  if (Number(current.roundid) === TIMER_TEST_ROUNDID) return true;
  const params = { roundid: current.roundid, heat: current.heat };
  const finished = await db.value<number>(
    'SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND heat = :heat'
    + ' AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)',
    params,
  ) ?? 0;
  if (finished > 0) return false;
  const ready = await db.value<number>(
    'SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND heat = :heat'
    + ' AND finishtime IS NULL AND finishplace IS NULL',
    params,
  ) ?? 0;
  return ready !== 0;
}

/** set_racing_state(): false if turning racing on is refused. */
export async function setRacingState(ctx: RacingContext, on: boolean | number): Promise<boolean> {
  const state = on ? 1 : 0;
  const current = await getRunningRound(ctx.db, ctx.settings);
  if (state) {
    if (!await racingStateAllowed(ctx.db, current)) return false;
    if (!current.now_racing) await ctx.replay.start(current);
  } else if (current.now_racing) {
    await ctx.replay.cancel();
  }
  await ctx.settings.set('NowRacingState', state);
  await ctx.settings.set('refused-results', 0);
  return true;
}

export async function roundIsCompleted(db: TypedDb, roundid: RunningRound['roundid']): Promise<boolean> {
  const param = roundid === undefined || roundid === null
    ? null
    : typeof roundid === 'boolean'
      ? (roundid ? 1 : 0)
      : roundid;
  return (await db.value<number>(
    "SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND (completed IS NULL OR completed = '')",
    { roundid: param },
  ) ?? 0) === 0;
}

export async function getNextHeat(
  db: TypedDb,
  current: RunningRound,
  requested: string | number | boolean | null | undefined,
): Promise<NextHeat | false> {
  if (current.use_master_sched && !isNumericValue(requested) && Number(current.roundid) !== TIMER_TEST_ROUNDID) {
    let row: { roundid: number; heat: number } | undefined;
    if (requested === 'next-up') {
      row = await db.one<{ roundid: number; heat: number }>(
        'SELECT roundid, heat FROM RaceChart WHERE masterheat = (SELECT MIN(masterheat)'
        + ' FROM RaceChart WHERE (finishtime IS NULL AND finishplace IS NULL))',
      );
    } else if (
      current.roundid !== undefined
      && current.roundid !== null
      && current.roundid !== false
      && current.heat !== undefined
      && current.heat !== null
      && current.heat !== false
    ) {
      row = await db.one<{ roundid: number; heat: number }>(
        'SELECT roundid, heat FROM RaceChart WHERE masterheat ='
        + ' (SELECT DISTINCT masterheat FROM RaceChart WHERE roundid = :roundid AND heat = :heat) + :delta',
        { roundid: current.roundid, heat: current.heat, delta: requested === 'prev' ? -1 : 1 },
      );
    } else {
      row = await db.one<{ roundid: number; heat: number }>('SELECT roundid, heat FROM RaceChart WHERE masterheat = 1');
    }
    return row ? { roundid: row.roundid, heat: row.heat } : false;
  }
  let heat: RunningRound['heat'];
  if (requested === 'first') heat = 1;
  else if (requested === 'next' || requested === 'next-up') heat = toNumberOrZero(current.heat) + 1;
  else if (requested === 'prev') heat = toNumberOrZero(current.heat) - 1;
  else heat = requested;
  return { roundid: current.roundid, heat };
}

/**
 * advance_heat(&$current, $requested, $report_failure). Mutates `current` as
 * PHP does. Any truthy $report_failure reports through json_failure(): PHP
 * tests `$report_failure == 'json'`, which is also true for `true`.
 */
export async function advanceHeat(
  ctx: RacingContext,
  current: RunningRound,
  requested: string | number | boolean | null | undefined,
  reportFailure: boolean | 'json',
): Promise<boolean> {
  const { db, settings } = ctx;
  const next = await getNextHeat(db, current, requested);
  let ok = next !== false;
  if (!ok && reportFailure) {
    (ctx.json ?? NO_JSON).failure('nosuchheat', `No ${String(requested ?? '')} heat available.`);
  }

  if (next !== false && Number(next.roundid) !== TIMER_TEST_ROUNDID) {
    const rParam = next.roundid === undefined || next.roundid === null ? null : typeof next.roundid === 'boolean' ? (next.roundid ? 1 : 0) : next.roundid;
    const hParam = next.heat === undefined || next.heat === null ? null : typeof next.heat === 'boolean' ? (next.heat ? 1 : 0) : next.heat;
    ok = (await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid AND heat = :heat', {
      roundid: rParam,
      heat: hParam,
    }) ?? 0) > 0;
  }

  if (!ok) {
    await setRacingState(ctx, 0);
    if (requested === 'next' && await roundIsCompleted(db, current.roundid)) {
      await playlistAfterRound(ctx, current.roundid);
    }
    if (reportFailure) {
      (ctx.json ?? NO_JSON).failure(
        'nosuchheat',
        `No heat ${next ? String(next.heat ?? '') : ''} scheduled for roundid ${next ? String(next.roundid ?? '') : ''}.`,
      );
    }
  }

  if (ok && next !== false) {
    const { roundid, heat } = next;
    await ctx.replay.cancel();
    const rVal = typeof roundid === 'boolean' ? (roundid ? 1 : 0) : (roundid ?? '');
    const hVal = typeof heat === 'boolean' ? (heat ? 1 : 0) : (heat ?? '');
    await setCurrentHeat(db, settings, rVal, hVal);

    // PHP writes `if ($requested = 'next-up' || ...)`, an assignment that is
    // always true, so ClassID is always rewritten and `$requested == 'next'`
    // below evaluates `true == 'next'` (which is true in PHP!).
    const requestedIsTrue = true;
    const classid = await db.value<number>('SELECT classid FROM Rounds WHERE roundid = :roundid', { roundid: rVal });
    await settings.set('ClassID', classid ?? '');

    if (current.now_racing) {
      current.roundid = roundid;
      current.heat = heat;
      if (!await racingStateAllowed(db, current)) {
        await setRacingState(ctx, 0);
        if (requestedIsTrue && await roundIsCompleted(db, roundid)) {
          await playlistAfterRound(ctx, roundid);
        }
      } else {
        await ctx.replay.start(current);
      }
    }
  }
  return ok;
}

export async function cancelRunningRound(ctx: RacingContext): Promise<void> {
  await setRacingState(ctx, 0);
  await setCurrentHeat(ctx.db, ctx.settings, -1, -1);
  await ctx.settings.set('ClassID', -1);
}

export async function maybeCancelRunningRound(ctx: RacingContext, roundid: number | string): Promise<void> {
  const current = await getRunningRound(ctx.db, ctx.settings);
  if (
    current.roundid !== undefined
    && current.roundid !== null
    && current.roundid !== false
    && Number(roundid) === Number(current.roundid)
  ) {
    await cancelRunningRound(ctx);
  }
}

export function mangledName(
  row: { firstname?: string | null; lastname?: string | null },
  style: number | string | null | undefined,
): string {
  const first = row.firstname ?? '';
  const last = row.lastname ?? '';
  if (Number(style) === FIRST_NAME_LAST_INITIAL) {
    // substr() counts bytes; keep the first byte's character for ASCII names.
    return `${first} ${Buffer.from(last).subarray(0, 1).toString('latin1')}.`;
  }
  return `${first} ${last}`;
}

/** ordinal() from inc/ordinals.inc: 1st, 2nd, 3rd, 4th ... 21st, and "T2nd" for ties. */
export function ordinal(n: number | string): string | null {
  if (typeof n === 'string' && n[0] === 'T') {
    const rest = ordinal(n.slice(1));
    return rest === null ? null : `T${rest}`;
  }
  const num = Number(n);
  if (num > 20 && num % 10 !== 0) {
    const rest = ordinal(num % 10);
    return rest === null ? null : `${Math.floor(num / 10)}${rest}`;
  }
  if (num < 4) {
    return ({ 1: '1st', 2: '2nd', 3: '3rd' } as Record<string, string>)[String(n)] ?? null;
  }
  return `${n}th`;
}

export function formatFinishTime(format: string, time: number | string): string {
  const n = typeof time === 'number' ? time : Number(time);
  const m = format.match(/%([-+ 0]*)(\d+)?(?:\.(\d+))?[fF]/);
  if (!m || !Number.isFinite(n)) return String(time);
  const flags = m[1] ?? '';
  const width = m[2] ? Number(m[2]) : 0;
  const prec = m[3] ? Math.min(Number(m[3]), 20) : 6;
  const body = Math.abs(n).toFixed(prec);
  const sign = n < 0 ? '-' : flags.includes('+') ? '+' : '';
  let s = sign + body;
  if (s.length < width) {
    const padChar = flags.includes('0') && !flags.includes('-') ? '0' : ' ';
    if (flags.includes('-')) s += ' '.repeat(width - s.length);
    else if (padChar === '0' && sign) s = sign + '0'.repeat(width - s.length) + body;
    else s = padChar.repeat(width - s.length) + s;
  }
  return format.replace(/%[-+ 0]*\d*(?:\.\d+)?[fF]/, s);
}

/** schedule_signature() from inc/rounds.inc: roundid -> "resultid-racerid/..." */
export async function scheduleSignature(db: TypedDb): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const row of await db.all<{ roundid: number }>(
    'SELECT roundid FROM Rounds WHERE NOT EXISTS(SELECT 1 FROM RaceChart WHERE RaceChart.roundid = Rounds.roundid) ORDER BY roundid',
  )) {
    result.set(String(row.roundid), '');
  }
  let last = -1;
  let signature = '';
  for (const row of await db.all<{
    roundid: number;
    round: number;
    heat: number;
    lane: number;
    resultid: number;
    racerid: number;
  }>(
    'SELECT Rounds.roundid, round, heat, lane, resultid, racerid FROM Rounds'
    + ' INNER JOIN RaceChart ON RaceChart.roundid = Rounds.roundid ORDER BY Rounds.roundid, Rounds.classid, heat, lane',
  )) {
    if (row.roundid !== last) {
      if (last >= 0) result.set(String(last), signature);
      signature = '';
      last = row.roundid;
    }
    if (signature.length > 0) signature += '/';
    signature += `${row.resultid}-${row.racerid}`;
  }
  if (last >= 0) result.set(String(last), signature);
  return result;
}

/** An id or count kept as text (RaceInfo, a comma list) as the number it is; other values as they are. */
export function asId<T>(v: T): T | number {
  return typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v;
}

export async function jsonCurrentHeat(db: TypedDb, now: RunningRound): Promise<Record<string, unknown>> {
  const rParam = now.roundid === undefined || now.roundid === null ? null
    : typeof now.roundid === 'boolean' ? (now.roundid ? 1 : 0) : now.roundid;
  const hParam = now.heat === undefined || now.heat === null ? null
    : typeof now.heat === 'boolean' ? (now.heat ? 1 : 0) : now.heat;

  const heat: Record<string, unknown> = {
    now_racing: Boolean(now.now_racing),
    use_master_sched: Boolean(now.use_master_sched),
    use_points: Boolean(now.use_points),
    classid: asId(now.classid ?? null),
    roundid: asId(now.roundid ?? null),
    round: now.round ?? null,
    tbodyid: asId(now.use_master_sched ? (now.round ?? null) : (now.roundid ?? null)),
    heat: asId(now.heat ?? null),
    'number-of-heats': await db.value<number>('SELECT MAX(heat) FROM RaceChart WHERE roundid = :roundid', {
      roundid: rParam,
    }) ?? 0,
  };
  if (await useGroups(db)) heat.class = now.class;
  if (now.use_master_sched) {
    heat.masterheat = await db.value<number | null>(
      'SELECT masterheat FROM RaceChart WHERE roundid = :roundid AND heat = :heat',
      { roundid: rParam, heat: hParam },
    ) ?? false;
    heat.max_masterheat = await db.value<number | null>('SELECT MAX(masterheat) FROM RaceChart') ?? false;
  }
  return heat;
}

export function finishtimeFormat(settings: Settings): string {
  return settings.string('finish-formatting', '%5.3f');
}

export async function jsonCurrentRacers(
  db: TypedDb,
  settings: Settings,
  now: RunningRound,
  nameStyle: number | string,
  render?: PhotoRender,
  render2?: PhotoRender,
): Promise<Record<string, unknown>[]> {
  const subgroups = useSubgroups(settings);
  const fmt = finishtimeFormat(settings);
  const rParam = now.roundid === undefined || now.roundid === null ? null
    : typeof now.roundid === 'boolean' ? (now.roundid ? 1 : 0) : now.roundid;
  const hParam = now.heat === undefined || now.heat === null ? null
    : typeof now.heat === 'boolean' ? (now.heat ? 1 : 0) : now.heat;
  const rows = await db.all<{
    lane: number;
    racerid: number;
    carnumber: number;
    lastname: string;
    firstname: string;
    carname: string | null;
    rank: string;
    finishtime: number | null;
    finishplace: number | null;
    imagefile: string | null;
    carphoto: string | null;
    note: string | null;
  }>(
    'SELECT lane, RegistrationInfo.racerid, carnumber, lastname, firstname, carname, rank,'
    + ' finishtime, finishplace, imagefile, carphoto, note'
    + ' FROM RaceChart INNER JOIN RegistrationInfo ON RaceChart.racerid = RegistrationInfo.racerid'
    + ' INNER JOIN Ranks ON RegistrationInfo.rankid = Ranks.rankid'
    + ' WHERE roundid = :roundid AND heat = :heat ORDER BY lane',
    { roundid: rParam, heat: hParam },
  );
  return rows.map((row) => {
    const racer: Record<string, unknown> = {
      lane: row.lane,
      racerid: row.racerid,
      name: mangledName(row, nameStyle),
      carname: row.carname,
      carnumber: row.carnumber,
      note: row.note,
      photo: render ? render.urlForRow(row) : '',
      finishtime: row.finishtime !== null && row.finishtime !== 0 ? formatFinishTime(fmt, row.finishtime) : '',
      finishplace: row.finishplace !== null && row.finishplace !== 0 ? row.finishplace : '',
    };
    if (render2) racer.photo2 = render2.urlForRow(row);
    if (subgroups) racer.subgroup = row.rank;
    return racer;
  });
}

export async function jsonHeatResults(
  db: TypedDb,
  settings: Settings,
  roundid: number | string,
  heat: number | string,
): Promise<Record<string, unknown>[]> {
  const trackLength = Number(settings.string('track-length', '40')) || 0;
  const fmt = finishtimeFormat(settings);
  const fpsToScaleMph = 3600 * 25 / 5280;
  return (await db.all<{ lane: number; finishtime: number | null; finishplace: number | null; completed: string | null }>(
    'SELECT lane, finishtime, finishplace, completed FROM RaceChart'
    + ' WHERE roundid = :roundid AND heat = :heat AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)'
    + ' ORDER BY lane',
    { roundid, heat },
  )).map((row) => {
    const t = row.finishtime;
    const speed = t === null || t === 0 ? '--' : formatFinishTime('%4.1f', (trackLength / t) * fpsToScaleMph);
    return {
      lane: row.lane,
      time: formatFinishTime(fmt, t ?? 0),
      place: row.finishplace,
      speed,
    };
  });
}

export function jsonLastHeat(settings: Settings): string {
  const parts = settings.string('last_heat', '').split('#');
  return parts.length < 2 ? 'none' : parts.length === 2 ? 'available' : 'recoverable';
}

export async function bestTimes(db: TypedDb): Promise<Record<string, unknown>[]> {
  return (await db.all<{ carnumber: number; finishtime: number }>(
    'SELECT carnumber, COALESCE(finishtime, finishplace) AS finishtime'
    + ' FROM RaceChart JOIN RegistrationInfo USING (racerid) JOIN Roster USING (racerid, roundid)'
    + ' WHERE (finishtime IS NOT NULL AND finishtime > 0)'
    + '    OR (finishtime IS NULL AND finishplace IS NOT NULL AND finishplace > 0)'
    + ' ORDER BY COALESCE(finishtime, finishplace), RaceChart.resultid LIMIT 15',
  )).map((row) => ({
    carnumber: row.carnumber,
    finishtime: new JsonFloat(row.finishtime),
  }));
}

export async function jsonOndeck(db: TypedDb, settings: Settings, now: RunningRound, photos: Photos): Promise<Record<string, unknown>> {
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const fmt = finishtimeFormat(settings);
  const ondeck: Record<string, unknown> = {};
  let where = '';
  const params: Record<string, number | string | null> = {};
  let order: string;
  if (now.use_master_sched) {
    where = 'WHERE round = :round';
    params.round = now.round === undefined || now.round === null ? null
      : typeof now.round === 'boolean' ? (now.round ? 1 : 0) : now.round;
    order = 'masterheat';
  } else {
    order = 'round, Classes.sortorder, Classes.classid, heat';
  }
  const next = await getNextHeat(db, now, 'next');
  if (next !== false) ondeck.next = { roundid: asId(next.roundid), heat: asId(next.heat) };
  const rows = await db.all<{
    resultid: number;
    roundid: number;
    heat: number;
    lane: number;
    racerid: number;
    firstname: string;
    lastname: string;
    carnumber: number;
    carphoto: string | null;
    finishtime: number | null;
    finishplace: number | null;
    completed: string | null;
    masterheat: number | null;
  }>(
    'SELECT resultid, RaceChart.roundid, heat, lane, RaceChart.racerid, firstname, lastname, carnumber, carphoto, '
    + ' finishtime, finishplace, completed, masterheat'
    + ' FROM RaceChart INNER JOIN Rounds ON Rounds.roundid = RaceChart.roundid'
    + ' INNER JOIN Classes ON Classes.classid = RaceChart.classid'
    + ' INNER JOIN RegistrationInfo ON RegistrationInfo.racerid = RaceChart.racerid '
    + where + ' ORDER BY ' + order + ', lane',
    params,
  );
  const render = photos.car().lookup(RENDER_CROPPED)!;
  ondeck.chart = rows.map((row) => ({
    resultid: row.resultid,
    roundid: row.roundid,
    heat: row.heat,
    lane: row.lane,
    racerid: row.racerid,
    name: mangledName(row, nameStyle),
    carnumber: row.carnumber,
    masterheat: row.masterheat,
    result: !row.completed || row.completed === '0' ? ''
      : now.use_points ? 'z' + (ordinal(row.finishplace ?? 0) ?? '') : 'z' + formatFinishTime(fmt, row.finishtime ?? 0),
    carphoto: render.urlElementsForRow(row),
  }));
  return ondeck;
}
