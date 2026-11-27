// Runs schedule.reschedule's search (which may take up to ten seconds) off the
// main thread, so timer messages and screen polls keep being answered.

import { parentPort, workerData } from 'node:worker_threads';
import { type RacerId, ScheduleAdjuster } from '../domain/reschedule.ts';

interface Job {
  state: Record<string, unknown>;
  racerids: RacerId[];
  /** Stop starting new injections once this many seconds have passed since `since`. */
  limit: number | null;
  since: number;
}

const job = workerData as Job;
const adj = ScheduleAdjuster.fromState(job.state);
const attempted: RacerId[] = [];
for (const racerid of job.racerids) {
  if (job.limit === null || Math.floor(Date.now() / 1000) - job.since < job.limit) {
    attempted.push(racerid);
    adj.injectNewRacer(racerid);
  }
}
parentPort!.postMessage({ state: adj.state(), attempted });
