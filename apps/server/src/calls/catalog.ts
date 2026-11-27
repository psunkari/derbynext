// Every call written with calls/define.ts, and their types for the pages
// (apps/web/src/calls.ts checks act() and ask() against CallTypes).

import type { AppContext } from '../app-context.ts';
import type { Fields, SentInput } from './define.ts';
import { barcodeAction, sessionCalls } from '../routes/sessions.ts';
import { ballotCalls } from '../routes/ballots.ts';
import { checkinCalls } from '../routes/checkin.ts';
import { planCalls } from '../routes/plan.ts';
import { practiceCalls } from '../routes/practice.ts';
import { groupMoveCalls } from '../routes/group-moves.ts';
import { photoEditCalls } from '../routes/photo-edit.ts';
import { replayCalls } from '../routes/replay.ts';
import { votingAndStatsCalls } from '../routes/voting-and-stats.ts';
import { playlistCalls } from '../routes/playlist-admin.ts';
import { awardCalls } from '../routes/awards.ts';
import { photoUploadCalls } from '../routes/photo-upload.ts';
import { classAdminCalls } from '../routes/class-admin.ts';
import { partitionAdminCalls } from '../routes/partition-admin.ts';
import { kioskAdminCalls } from '../routes/kiosk-admin.ts';
import { racerAdminCalls } from '../routes/racer-admin.ts';
import { settingsAndRacerCalls } from '../routes/settings-and-racers.ts';
import { databaseCheckCalls } from '../routes/database-check.ts';
import { signupCalls } from '../routes/signup.ts';
import { timerControlCalls } from '../routes/timer-controls.ts';
import { liveScreenCalls } from '../routes/live-screens.ts';
import { rosterCalls } from '../routes/rosters.ts';
import { schedulingCalls } from '../routes/scheduling.ts';
import { heatControlCalls } from '../routes/heat-controls.ts';
import { setupCalls } from '../routes/setup.ts';
import { messageCalls } from '../routes/messages.ts';
import { videoCalls } from '../routes/videos.ts';

export const CALLS = [
  ...checkinCalls,
  barcodeAction,
  ...planCalls,
  ...practiceCalls,
  ...groupMoveCalls,
  ...photoEditCalls,
  ...replayCalls,
  ...votingAndStatsCalls,
  ...playlistCalls,
  ...awardCalls,
  ...photoUploadCalls,
  ...classAdminCalls,
  ...partitionAdminCalls,
  ...kioskAdminCalls,
  ...racerAdminCalls,
  ...settingsAndRacerCalls,
  ...databaseCheckCalls,
  ...signupCalls,
  ...timerControlCalls,
  ...liveScreenCalls,
  ...rosterCalls,
  ...schedulingCalls,
  ...heatControlCalls,
  ...setupCalls,
  ...messageCalls,
  ...videoCalls,
] as const;

/** All of them, the ones that need the installation included. */
export function allCalls(app: AppContext) {
  return [...CALLS, ...sessionCalls(app), ...ballotCalls(app)] as const;
}

type Def = ReturnType<typeof allCalls>[number];
type InputSpec<D> = D extends { input: infer S extends Fields } ? S : never;
type Reply<D> = D extends { run(...args: never[]): infer O } ? Awaited<O> : never;

/** A call's name, what a page sends it, and what it replies. */
export type CallTypes = {
  [D in Def as D['name']]: { kind: D['kind']; input: SentInput<InputSpec<D>>; reply: Reply<D> };
};
export type ActionName = { [N in keyof CallTypes]: CallTypes[N]['kind'] extends 'action' ? N : never }[keyof CallTypes];
export type QueryName = { [N in keyof CallTypes]: CallTypes[N]['kind'] extends 'query' ? N : never }[keyof CallTypes];
