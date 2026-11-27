// The racing order (the Playlist table): adding, changing, reordering and
// removing its entries, and starting it.

import { action, field, ReplySink, refuse } from '../calls/define.ts';
import { currentSchema } from '../db/schema.ts';
import { useGroups } from '../domain/groups.ts';
import { firstPlaylistEntry } from '../domain/playlist.ts';
import { setRacingState, startPlaylistEntry } from '../domain/racing.ts';
import { Permission } from '../session/permissions.ts';
import { racingFor, ready as racingReady } from './heat-controls.ts';

/** Starts racing with the first entry not yet raced. */
export const playlistStart = action({
  name: 'playlist.start',
  permission: Permission.ControlRace,
  ready: racingReady,
  input: {},
  async run(ctx) {
    const first = await firstPlaylistEntry(ctx.db);
    if (!first) refuse('nothing-to-race', 'Everything in the racing order has been raced.');
    const sink = new ReplySink();
    const racing = await racingFor(ctx, sink);
    await startPlaylistEntry(racing, first);
    await setRacingState(racing, 1);
    ctx.log('Started the racing order');
    return sink.reply();
  },
});

export const playlistDelete = action({
  name: 'playlist.delete',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { queueid: field.id() },
  async run({ db }, { queueid }) {
    await db.run('DELETE FROM Playlist WHERE queueid = :queueid', { queueid });
  },
});

/** The new order: queueid_<position>=<queueid> for each entry. */
export const playlistOrder = action({
  name: 'playlist.order',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, raw }) {
    for (const [key, val] of raw) {
      const seq = /^queueid_(\d+)$/.exec(key)?.[1];
      if (seq === undefined) continue;
      if (!/^\d+$/.test(val)) refuse('bad-input', `${key} should be a queue id`);
      await db.run('UPDATE Playlist SET seq = :seq WHERE queueid = :queueid', { seq: Number(seq), queueid: Number(val) });
    }
  },
});

const entryFields = {
  /** Only the top this many racers go on (0: all). */
  top: field.int(0),
  bucketed: field.bool(false),
  n_times_per_lane: field.int(-1),
  sceneid_at_finish: field.int(-1),
  continue_racing: field.bool(false),
};

export const playlistEdit = action({
  name: 'playlist.edit',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { queueid: field.id(), ...entryFields },
  async run({ db }, input) {
    await db.run(
      'UPDATE Playlist SET bucket_limit = :top, bucketed = :bucketed, n_times_per_lane = :ntimes,'
      + ' sceneid_at_finish = :sceneid, continue_racing = :continue WHERE queueid = :queueid',
      {
        queueid: input.queueid,
        top: input.top,
        bucketed: input.bucketed ? 1 : 0,
        ntimes: input.n_times_per_lane,
        sceneid: input.sceneid_at_finish,
        continue: input.continue_racing ? 1 : 0,
      },
    );
  },
});

export const playlistAdd = action({
  name: 'playlist.add',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { classid: field.id(), round: field.id(), ...entryFields },
  async run({ db }, input) {
    const seq = 1 + (await db.value<number>('SELECT COALESCE(MAX(seq), 0) FROM Playlist') ?? 0);
    await db.run(
      'INSERT INTO Playlist(seq, classid, round, bucket_limit, bucketed, n_times_per_lane, sceneid_at_finish, continue_racing)'
      + ' VALUES(:seq, :classid, :round, :top, :bucketed, :ntimes, :sceneid, :continue)',
      {
        seq,
        classid: input.classid,
        round: input.round,
        top: input.top,
        bucketed: input.bucketed ? 1 : 0,
        ntimes: input.n_times_per_lane,
        sceneid: input.sceneid_at_finish,
        continue: input.continue_racing ? 1 : 0,
      },
    );
    const entry = await db.one<Record<string, unknown>>(
      'SELECT queueid, seq, Playlist.classid, Playlist.round, bucket_limit, bucketed,'
      + ' n_times_per_lane, sceneid_at_finish, continue_racing, Classes.classid, class, round,'
      + (await useGroups(db) ? "class || ', ' || " : '') + "'Round ' || round AS roundname"
      + ' FROM Playlist INNER JOIN Classes ON Playlist.classid = Classes.classid WHERE seq = :seq',
      { seq },
    );
    return { 'queue-entry': entry ?? null };
  },
});

export const playlistCalls = [playlistStart, playlistDelete, playlistOrder, playlistEdit, playlistAdd] as const;
