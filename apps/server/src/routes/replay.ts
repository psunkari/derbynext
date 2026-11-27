// The replay camera's calls: its poll (report status, collect commands), and
// the Race Console's Test and Replay buttons.

import { action, field } from '../calls/define.ts';
import { currentSchema } from '../db/schema.ts';
import { Replay, REPLAY_CONNECTED } from '../domain/replay.ts';
import { Permission } from '../session/permissions.ts';

/** The replay page's poll; it signs in as the Race Coordinator or the Timer. */
export const replayMessage = action({
  name: 'replay.message',
  permission: Permission.ControlRace | Permission.TimerMessage,
  ready: currentSchema,
  input: { status: field.optText() },
  async run({ db, settings, session }, input) {
    const replay = await Replay.load(db, session.homedir);
    const connected = replay.state() === REPLAY_CONNECTED;
    if (!connected) await settings.set('replay_state', REPLAY_CONNECTED);
    await settings.set('replay_reported', input.status ?? null);
    await settings.set('replay_last_contact', Math.floor(Date.now() / 1000));
    const queue = [...(await replay.drainQueue()).values()];
    // A newly connected camera is greeted first
    return { replay: connected ? queue : ['HELLO', ...queue] };
  },
});

export const replayTest = action({
  name: 'replay.test',
  permission: Permission.ControlRace,
  ready: currentSchema,
  input: {},
  async run({ db, session }) {
    await (await Replay.load(db, session.homedir)).test();
  },
});

export const replayTrigger = action({
  name: 'replay.trigger',
  permission: Permission.ControlRace,
  ready: currentSchema,
  input: {},
  async run({ db, session }) {
    await (await Replay.load(db, session.homedir)).replay();
  },
});

export const replayCalls = [replayMessage, replayTest, replayTrigger] as const;
