// Rounds: building the roster for a new round (a follow-on round, or the
// first round of a group or of a new combined group, for a final), and
// removing a round that isn't scheduled.

import { heatName } from '../domain/race-events.ts';
import { action, field, refuse, ReplySink } from '../calls/define.ts';
import {
  calculateRosterFollowOnRound,
  calculateRosterFromClasses,
  calculateRosterFromSubgroups,
  makeNewRound,
  writeRosterEntries,
} from '../domain/playlist.ts';
import type { Finalist } from '../domain/playlist.ts';
import { Replay } from '../domain/replay.ts';
import { createAggregateClass, maybeCleanUpAggregateClassForRound } from '../domain/groups.ts';
import { recordAction } from '../domain/racers.ts';
import { maybeCancelRunningRound } from '../domain/racing.ts';
import { classesAndRanks } from '../domain/standings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { Permission } from '../session/permissions.ts';
import { consolePollFor, readyForPolls } from './live-screens.ts';

async function prepareNewRound(db: TypedDb, classid: number, newRound: number): Promise<number> {
  const existing = await db.value<number>('SELECT roundid FROM Rounds WHERE round = :round AND classid = :classid', {
    round: newRound,
    classid,
  });
  if (existing !== undefined && existing !== 0) {
    await db.run('DELETE FROM Roster WHERE roundid = :roundid', { roundid: existing });
    return existing;
  }
  return await makeNewRound(db, classid, newRound);
}

/**
 * A new round's roster: after roundid (the next round of its group), or the
 * first round of classid, or of a new combined group named classname made
 * from the classid_<id> and rankid_<id> fields sent. top: only the fastest
 * this many (per group or subgroup, when bucketed).
 */
export const rosterNew = action({
  name: 'roster.new',
  permission: Permission.ControlRace,
  ready: readyForPolls,
  input: {
    roundid: field.optInt(),
    classid: field.int(0),
    classname: field.optText(),
    top: field.int(0),
    bucketed: field.bool(false),
  },
  async run(ctx, input) {
    const { db, settings, raw } = ctx;
    let classid: number;
    let newRoundid: number;
    let finalists: Finalist[];
    let concerns: string[];
    if (input.roundid !== undefined) {
      const row = await db.one<{ classid: number | null; round: number | null }>('SELECT classid, round FROM Rounds WHERE roundid = :roundid', { roundid: input.roundid });
      if (!row || row.classid === null || row.round === null) refuse('no-such-round', `There is no round ${input.roundid}.`);
      classid = row.classid;
      newRoundid = await prepareNewRound(db, classid, 1 + row.round);
      [finalists, concerns] = await calculateRosterFollowOnRound(db, classid, input.bucketed, input.top);
    } else {
      if (input.classname !== undefined) {
        const { ranks } = await classesAndRanks(db);
        const classids = new Set<string | number>();
        const rankids: string[] = [];
        for (const [key] of raw) {
          if (key.startsWith('classid_')) {
            classids.add(key.slice('classid_'.length));
          } else if (key.startsWith('rankid_')) {
            const r = key.slice('rankid_'.length);
            rankids.push(r);
            const rankClassid = ranks.get(r)?.classid;
            classids.add(typeof rankClassid === 'string' || typeof rankClassid === 'number' ? String(rankClassid) : '');
          }
        }
        classid = Number(await createAggregateClass(db, input.classname, [...classids], rankids, false));
        await settings.set('full-field-calc', classid);
      } else {
        classid = input.classid;
      }
      newRoundid = await prepareNewRound(db, classid, 1);
      const details = await db.one<{ constituents: string | null; rankids: string | null }>(
        'SELECT constituents, rankids FROM Classes WHERE classid = :classid', { classid },
      );
      const nonEmpty = (v: string | null | undefined) => (v ?? '').split(',').filter((x) => x.length > 0);
      [finalists, concerns] = !details?.rankids || details.rankids === '0'
        ? await calculateRosterFromClasses(db, nonEmpty(details?.constituents), input.bucketed, input.top)
        : await calculateRosterFromSubgroups(db, nonEmpty(details.rankids), input.bucketed, input.top);
    }
    await writeRosterEntries(db, newRoundid, classid, finalists);
    const found = { finalists, ...(concerns.length > 0 ? { concerns } : {}) };
    if (finalists.length === 0) refuse('no_racers', 'No eligible racers found.', found);
    ctx.log(`Made ${await heatName(db, newRoundid, null)} with ${finalists.length} racer${finalists.length === 1 ? '' : 's'}`);
    return { ...found, 'new-round': { roundid: newRoundid }, ...await consolePollFor(ctx) };
  },
});

/** Removes a round that has no heats scheduled (not a group's first round, unless it's a combined group's). */
export const rosterDelete = action({
  name: 'roster.delete',
  permission: Permission.ControlRace,
  ready: readyForPolls,
  input: { roundid: field.id() },
  async run(ctx, { roundid }) {
    const { db, settings, session } = ctx;
    const row = await db.one<{ classid: number | null; round: number | null }>('SELECT classid, round FROM Rounds WHERE roundid = :roundid', { roundid });
    if (!row || row.round === null) refuse('bad_param', 'No such round exists');
    if ((await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE roundid = :roundid', { roundid }) ?? 0) > 0) {
      refuse('scheduled', 'Heats are scheduled for this round; remove before proceeding');
    }
    const constituents = await db.value<string>('SELECT constituents FROM Classes WHERE classid = :classid', { classid: row.classid });
    if (row.round === 1 && !constituents) refuse('first_round', "Can't remove a first round of an organic class.");
    ctx.log(`Removed ${await heatName(db, roundid, null)}`);
    await db.run('DELETE FROM Roster WHERE roundid = :roundid', { roundid });
    await maybeCleanUpAggregateClassForRound(db, roundid);
    await db.run('DELETE FROM Rounds WHERE roundid = :roundid', { roundid });
    const sink = new ReplySink();
    await maybeCancelRunningRound({ db, settings, replay: await Replay.load(db, session.homedir), json: sink }, roundid);
    await recordAction(db, { action: 'round.*delete', roundid });
    return { ...sink.reply(), ...await consolePollFor(ctx) };
  },
});

export const rosterCalls = [rosterNew, rosterDelete] as const;
