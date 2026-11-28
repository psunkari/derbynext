// Port of website/ajax/action.timer-message.inc (plus the parts of
// DerbyNet's action.php that ran around it): the conversation with the timer
// software. Each message reports what the timer did (HELLO, IDENTIFIED,
// STARTED, FINISHED, HEARTBEAT, MALFUNCTION, FLAGS); each reply tells the
// timer what to do next ("heat-ready", "abort", "remote-start", ...). DerbyNet
// replied in XML; DerbyNext replies in JSON (see TimerReply).

import { currentRace } from '../http/race-context.ts';
import { heatName, logEvent } from '../domain/race-events.ts';
import { holdIfSuspect } from '../domain/autopilot.ts';
import type { AppContext } from '../app-context.ts';
import { raceKey } from '../app-context.ts';
import { currentSchema, NO_RACE, notReadyMessage } from '../db/schema.ts';
import { Settings } from '../db/settings.ts';
import { TypedDb } from '../db/typed-db.ts';
import { raceDb } from '../db/race-db.ts';
import { Permission } from '../session/permissions.ts';
import { TIMER_TEST_ROUNDID } from '../db/types.ts';
import { Replay } from '../domain/replay.ts';
import { isAllZeroes, parseHeatResults, writeHeatResults } from '../domain/heat-results.ts';
import { recordAction } from '../domain/racers.ts';
import { advanceHeat, getRacingState, getRunningRound, setRacingState } from '../domain/racing.ts';
import type { RacingContext } from '../domain/racing.ts';
import {
  decodeTimerFlags,
  remoteStartPending,
  sendTimerAssignments,
  setHasRemoteStart,
  setTimerLogFile,
  TimerState,
  TIMER_CONNECTED,
  TIMER_NOT_CONNECTED,
  TIMER_RUNNING,
  TIMER_SEARCHING,
  TIMER_STAGING,
  TIMER_UNCONFIRMED,
} from '../domain/timer.ts';
import type { CallHandler, CallReply } from '../calls.ts';
import { parseForm } from '../http/wire.ts';
import type { TimerReply } from '../timer/protocol.ts';

const TIMER_MESSAGE_PERMISSION = 4096;

function isTruthyStr(v: string | number | null | undefined): boolean {
  return v !== undefined && v !== null && v !== '' && v !== '0' && v !== 0;
}

function isZeroStr(v: string | undefined): boolean {
  if (v === undefined || v === '') return false;
  const n = Number(v);
  return Number.isFinite(n) && n === 0;
}

export type { TimerReply };

/**
 * One message from the timer and the server's reply: what the timer did,
 * and what it should do next. Used for timer-message posts, and by the
 * simulated timer.
 */
export async function timerConversation(
  db: TypedDb,
  settings: Settings,
  post: Map<string, string>,
  opts: {
    permissions: number;
    homedir: string | false | null;
    userAgent: string | null;
    log?: (line: string) => void;
  },
): Promise<TimerReply> {
  if ((opts.permissions & TIMER_MESSAGE_PERMISSION) === 0) {
    return { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator', 'remote-log': false };
  }
  return await db.transaction(async () => await timerConversationInTx(db, settings, post, opts));
}

async function timerConversationInTx(
  db: TypedDb,
  settings: Settings,
  post: Map<string, string>,
  { permissions, homedir, userAgent, log = () => {} }: {
    permissions: number;
    homedir: string | false | null;
    userAgent: string | null;
    log?: (line: string) => void;
  },
): Promise<TimerReply> {
  const P = (k: string): string | undefined => post.get(k);
  const reply: TimerReply = { ok: true, 'remote-log': false };
  // The first refusal is the one reported
  const refuse = (code: string, message: string) => {
    if (!reply.ok) return;
    reply.ok = false;
    reply.code = code;
    reply.message = message;
  };
  const replay = await Replay.load(db, homedir, log);
  const ctx: RacingContext = { db, settings, replay };

  const remoteStart = P('remote-start') ?? 'NO';
  const message = P('message');

  let racingState = getRacingState(settings);
  const timerState = await TimerState.load(db, settings);

  if ((permissions & TIMER_MESSAGE_PERMISSION) !== 0) {
    await setHasRemoteStart(db, remoteStart === 'YES');

    if (message === 'HELLO') {
      timerState.toState(TIMER_SEARCHING);
      await setTimerLogFile(settings);
      const iface = P('interface');
      if (iface !== undefined) {
        const build = P('build');
        await settings.set('timer-interface', build !== undefined ? `${iface}-${build}` : iface);
      }
      const lastContact = Number(timerState.lastContact());
      let accept = true;
      const nowSec = Math.floor(Date.now() / 1000);
      if (Number.isFinite(lastContact) && lastContact >= 0 && lastContact + 1 >= nowSec) {
        const ua = settings.get('timer-agent');
        if (isTruthyStr(ua) && ua !== (userAgent ?? '')) {
          accept = false;
          reply.competing = ua!;
        }
      }
      if (accept) await settings.set('timer-agent', userAgent ?? '');
      reply.query = true;
      await logEvent(db, accept ? 'The timer made contact' : 'A second timer tried to connect and was turned away');
    } else if (message === 'IDENTIFIED') {
      const lc = P('lane_count');
      if (lc !== undefined && Number(lc) > 0) {
        await settings.set('reported_lane_count', lc);
        await settings.set('lane_count', lc);
      }
      const timer = P('timer');
      if (timer !== undefined) await settings.set('timer-type', timer);
      const human = P('human');
      if (human !== undefined) await settings.set('timer-human', human);
      const ident = P('ident');
      if (ident !== undefined) await settings.set('timer-ident', ident);
      const options = P('options');
      if (options !== undefined) await settings.set('timer-options', options);
      const vid = P('vid');
      if (isTruthyStr(vid)) await settings.set('timer-vid', vid!);
      const pid = P('pid');
      if (isTruthyStr(pid)) await settings.set('timer-pid', pid!);
      if (isZeroStr(P('confirmed'))) {
        timerState.toState(TIMER_UNCONFIRMED);
      } else {
        timerState.toState(TIMER_CONNECTED);
      }
      await logEvent(db, `The timer is ready${human ? `: ${human}` : timer ? `: ${timer}` : ''}${lc ? `, ${lc} lanes` : ''}`);
    } else if (message === 'STARTED') {
      timerState.toState(TIMER_RUNNING);
      const now = await getRunningRound(db, settings);
      await logEvent(db, 'Heat started', await heatName(db, now.roundid, now.heat));
      await replay.raceStarts();
    } else if (message === 'FINISHED') {
      const nlanes = settings.laneCount();
      let results = parseHeatResults(post, nlanes);
      if (settings.boolean('reverse-lanes')) {
        const old = results;
        results = old.map((_, i) => old[nlanes - i - 1]);
      }
      if (!racingState) {
        refuse('notracing', 'Not racing now.');
        await settings.set('refused-results', 1 + settings.integer('refused-results', 0));
      } else if (isAllZeroes(results)) {
        // Stop racing and get a human to intervene
        await replay.replay();
        await setRacingState(ctx, 0);
        } else {
        if (await writeHeatResults(db, settings, post, results, refuse)) {
          await replay.replay();
          await settings.set('timer_current', '');
          const current = await getRunningRound(db, settings);
          const times = results.map((r, i) => (r.time !== undefined && r.time !== '' ? `lane ${i + 1}: ${r.time} s`
            : r.place !== undefined && r.place !== '' ? `lane ${i + 1}: place ${r.place}` : '')).filter(Boolean);
          await logEvent(db, `Heat finished${times.length ? `: ${times.join(', ')}` : ''}`, await heatName(db, current.roundid, current.heat));
          if (await holdIfSuspect(db, settings, Number(current.roundid), Number(current.heat))) {
            // DerbyNext's autopilot: a time far from the usual waits for the coordinator
            await setRacingState(ctx, 0);
          } else {
            await advanceHeat(ctx, current, 'next', false);
          }
          racingState = getRacingState(settings);
        }
        }
      timerState.toState(TIMER_CONNECTED);
    } else if (message === 'HEARTBEAT') {
      if (P('unhealthy') !== undefined) {
        if (!timerState.unhealthy()) timerState.toState(TIMER_SEARCHING);
      } else if (P('confirmed') !== undefined) {
        if (isZeroStr(P('confirmed'))) {
          timerState.toState(TIMER_UNCONFIRMED);
        } else if (timerState.is(TIMER_NOT_CONNECTED, TIMER_SEARCHING, TIMER_UNCONFIRMED)) {
          // #218: don't let "confirmed" flip STAGING or RUNNING back to CONNECTED
          timerState.toState(TIMER_CONNECTED);
        }
      } else if (timerState.unhealthy()) {
        timerState.toState(TIMER_CONNECTED);
      }
      const ua = settings.get('timer-agent');
      if (isTruthyStr(ua) && ua !== (userAgent ?? '')) reply.competing = ua!;
    } else if (message === 'MALFUNCTION') {
      const errorString = P('error') ?? 'Malfunction';
      await logEvent(db, `The timer reported a problem: ${errorString}`);
      if (timerState.is(TIMER_NOT_CONNECTED)) timerState.toState(TIMER_CONNECTED);
      if (isZeroStr(P('detectable'))) {
        timerState.setMalfunction(60, errorString);
      } else {
        timerState.setUnhealthy(errorString);
      }
    } else if (message === 'FLAGS') {
      await decodeTimerFlags(db, post);
    } else if (message === 'DISCONNECTED') {
      timerState.toState(TIMER_NOT_CONNECTED);
      await setHasRemoteStart(db, false);
      await settings.set('timer_current', '');
      await logEvent(db, 'The timer disconnected');
      await timerState.write(false);
      return reply;
    } else {
      refuse('notunderstood', `Message ${message ?? ''} not recognized.`);
    }

    // If the race moved on while the timer was staged for another heat, abort it.
    const timerCurrentRaw = settings.get('timer_current') ?? '';
    const current = await getRunningRound(db, settings);
    if (isTruthyStr(timerCurrentRaw)) {
      const [tcRound, tcHeat] = timerCurrentRaw.split('#');
      if (String(current.roundid ?? '') !== (tcRound ?? '') || String(current.heat ?? '') !== (tcHeat ?? '')) {
        reply.abort = true;
        if (!timerState.is(TIMER_UNCONFIRMED)) timerState.toState(TIMER_CONNECTED);
        await settings.set('timer_current', '');
      }
    }

    const tstate = Number(timerState.state());
    const tIs = (s: number) => tstate === s;
    if (racingState && (tIs(TIMER_CONNECTED) || tIs(TIMER_UNCONFIRMED))) {
      let pending = true;
      let mask = 0;
      const nlanes = settings.laneCount();
      if (Number(current.roundid) === TIMER_TEST_ROUNDID) {
        mask = (1 << nlanes) - 1 - settings.integer('tt-mask', 0);
      } else {
        const rParam = typeof current.roundid === 'boolean' ? (current.roundid ? 1 : 0) : (current.roundid ?? null);
        const hParam = typeof current.heat === 'boolean' ? (current.heat ? 1 : 0) : (current.heat ?? null);
        const rows = await db.all<{ lane: number; finishtime: number | string | null; finishplace: number | string | null }>(
          'SELECT lane, finishtime, finishplace FROM RaceChart'
          + ' WHERE roundid = :roundid AND heat = :heat ORDER BY lane',
          { roundid: rParam, heat: hParam },
        );
        for (const row of rows) {
          if (isTruthyStr(row.finishtime) || isTruthyStr(row.finishplace)) pending = false;
          mask |= 1 << (row.lane - 1);
        }
      }
      if (settings.boolean('reverse-lanes')) {
        const oldMask = mask;
        mask = 0;
        for (let l = 0; l < nlanes; ++l) {
          if ((oldMask & (1 << l)) !== 0) mask |= 1 << (nlanes - l - 1);
        }
      }
      if (pending) {
        reply['heat-ready'] = {
          'lane-mask': mask,
          class: String(current.class ?? ''),
          round: Number(current.round ?? 0),
          roundid: Number(current.roundid ?? 0),
          heat: Number(current.heat ?? 0),
          lanes: nlanes,
        };
        if (tIs(TIMER_CONNECTED)) timerState.toState(TIMER_STAGING);
        await settings.set('timer_current', `${String(current.roundid ?? '')}#${String(current.heat ?? '')}`);
      }
    }

    Object.assign(reply, await sendTimerAssignments(db));

    if (await remoteStartPending(settings)) reply['remote-start'] = true;

    reply['remote-log'] = settings.boolean('timer-send-logs');

    if (!racingState && (tIs(TIMER_STAGING) || tIs(TIMER_RUNNING))) {
      reply.abort = true;
      timerState.toState(TIMER_CONNECTED);
      await settings.set('timer_current', '');
    }
    await timerState.write(true);
  } else {
    return { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator', 'remote-log': false };
  }
  return reply;
}

/** When timer software last sent this server a message, by race (hosted: its address; locally ''). */
const lastRealTimerContact = new Map<string, number>();

/** When timer software last sent this server a message for this race (ms; 0 if never). */
export function realTimerLastContact(): number {
  return lastRealTimerContact.get(currentRace()?.slug ?? '') ?? 0;
}

/** A real timer (the one this computer drives, say) has just been in touch, for this race. */
export function noteRealTimerContact(now: number = Date.now()): void {
  lastRealTimerContact.set(currentRace()?.slug ?? '', now);
}

export function timerMessageHandler(app: AppContext, log: (line: string) => void = () => {}): CallHandler {
  return async ({ req, body }): Promise<CallReply | null> => {
    // Only plain form posts
    const type = (req.headers['content-type'] ?? '').toLowerCase();
    if (type !== '' && !type.startsWith('application/x-www-form-urlencoded')) return null;
    const post = parseForm(body.toString('utf8'));

    const { info, setCookies } = await app.session(req);
    const dbPath = raceKey(info.connection);
    if (!info.configured || !dbPath) return { ok: false, ...NO_RACE, values: {}, setCookies };

    const db = await raceDb(dbPath);
    if (!await currentSchema(db)) return { ok: false, ...await notReadyMessage(db), values: {}, setCookies };
    const settings = await Settings.load(db);
    const P = (k: string): string | undefined => post.get(k);
    const userAgent = req.headers['user-agent'] ?? null;
    if ((info.permissions & Permission.TimerMessage) === 0) {
      return { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator', values: { 'remote-log': false }, setCookies };
    }
    // Timer software is talking to us (the simulated timer steps aside)
    if (P('message') !== 'DISCONNECTED') noteRealTimerContact();

    // Every timer message but heartbeats goes in the race log.
    if (P('message') !== 'HEARTBEAT') {
      const args: Record<string, string> = {};
      for (const [k, v] of post) args[k] = k === 'password' ? '...' : v;
      await recordAction(db, args);
    }

    const { ok, code, message, ...values } = await timerConversation(db, settings, post, {
      permissions: info.permissions, homedir: info.homedir, userAgent, log,
    });
    return ok
      ? { ok: true, values, setCookies }
      : { ok: false, code: code!, message: message!, values, setCookies };
  };
}
