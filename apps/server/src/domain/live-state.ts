// Builds the typed LiveRaceState snapshot pushed over SSE and GET /api/race/state.

import { autopilotOn, heatToCheck, waitingWave } from './autopilot.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { jsonAllRounds } from './playlist.ts';
import { FULL_NAME, getRunningRound, jsonCurrentHeat, jsonCurrentRacers } from './racing.ts';
import { hasRemoteStart, jsonTimerState } from './timer.ts';

export interface LiveLaneEntry {
  lane: number;
  color: string;
  carNumber: string | number | null;
  name: string;
  carName: string;
  finishTime: string | number | null;
  finishPlace: number | null;
}

export interface LiveRoundSummary {
  roundid: number;
  round: number;
  classid: number;
  className: string;
  roundName: string;
  rosterSize: number;
  passedCount: number;
  heatsScheduled: number;
  heatsRun: number;
  isCurrent: boolean;
}

export interface LiveRaceState {
  nowRacing: boolean;
  /** DerbyNext's autopilot, and the group it's waiting on to check in */
  autopilot: {
    on: boolean;
    waiting: { classid: number; group: string; checkedIn: number; total: number } | null;
    /** A heat the bad-result guard held for the coordinator */
    check: { roundid: number; heat: number; group: string; lanes: { lane: number; carnumber: string; time: number }[];
      usual: { low: number; high: number } } | null;
  };
  usePoints: boolean;
  className: string;
  roundid: number;
  round: number;
  heat: number;
  numberOfHeats: number;
  timer: {
    state: number;
    message: string;
    lanes: number;
    /** The timer can start heats itself (an automatic gate release) */
    remoteStart: boolean;
    /** The server is playing the timer (Settings: simulated timer) */
    simulated: boolean;
    /** The plan says there's no timer: a finish-line phone enters places */
    none: boolean;
  };
  lanes: LiveLaneEntry[];
  rounds: LiveRoundSummary[];
}

export async function getLiveRaceState(db: TypedDb, settings: Settings): Promise<LiveRaceState> {
  const now = await getRunningRound(db);
  const heat = await jsonCurrentHeat(db, now);
  const colors = settings.laneColors();
  const racers = await jsonCurrentRacers(db, settings, now, settings.integer('name-style', FULL_NAME));
  const timerRaw = await jsonTimerState(db);
  const currentRoundId = Number(heat.roundid ?? now.roundid ?? 0);

  const lanes: LiveLaneEntry[] = racers.map((r) => {
    const laneNum = Number(r.lane ?? 0);
    return {
      lane: laneNum,
      color: colors[laneNum - 1] ?? 'none',
      carNumber: (r.carnumber as string | number | null) ?? null,
      name: String(r.name ?? ''),
      carName: String(r.carname ?? ''),
      finishTime: (r.finishtime as string | number | null) ?? null,
      finishPlace: r.finishplace !== undefined && r.finishplace !== null && r.finishplace !== '' ? Number(r.finishplace) : null,
    };
  });

  const rounds: LiveRoundSummary[] = (await jsonAllRounds(db, now)).map((r) => {
    const rid = Number(r.roundid ?? 0);
    return {
      roundid: rid,
      round: Number(r.round ?? 0),
      classid: Number(r.classid ?? 0),
      className: String(r.class ?? ''),
      roundName: String(r.roundname ?? ''),
      rosterSize: Number(r.roster_size ?? 0),
      passedCount: Number(r.passed ?? 0),
      heatsScheduled: Number(r.heats_scheduled ?? 0),
      heatsRun: Number(r.heats_run ?? 0),
      isCurrent: rid === currentRoundId && currentRoundId > 0,
    };
  });

  const waiting = await waitingWave(db, settings);
  return {
    nowRacing: Boolean(now.now_racing),
    autopilot: { on: autopilotOn(settings), waiting, check: heatToCheck(settings) },
    usePoints: settings.boolean('use-points'),
    className: String(heat.class ?? now.class ?? ''),
    roundid: currentRoundId,
    round: Number(heat.round ?? now.round ?? 0),
    heat: Number(heat.heat ?? now.heat ?? 0),
    numberOfHeats: Number(heat['number-of-heats'] ?? 0),
    timer: {
      state: Number(timerRaw.state ?? 0),
      message: String(timerRaw.message ?? ''),
      lanes: settings.laneCount(),
      remoteStart: hasRemoteStart(settings),
      simulated: settings.boolean('simulated-timer'),
      none: settings.string('derbynext-timer', '') === 'none' && !settings.boolean('simulated-timer'),
    },
    lanes,
    rounds,
  };
}
