// Voting on design awards. A voter is their browser's session (or a ballot
// code), let in by the ballot password, if there is one:
//   ballot.get  the voter's ballot: each open award, its vote limit, their votes
//   vote.cast   replace the voter's votes for one award

import { createHash, timingSafeEqual } from 'node:crypto';
import { publicPhones, votingOpen } from '../domain/phones.ts';
import type { IncomingMessage } from 'node:http';
import type { AppContext } from '../app-context.ts';
import { action, field, query, refuse } from '../calls/define.ts';
import { sqlDateTime, type TypedDb } from '../db/typed-db.ts';
import { clientIp, rateLimiter } from '../http/rate-limit.ts';

const BALLOTID = 1;
const BALLOTING_SCHEMA = 6;

function secretEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function remoteAddress(req: IncomingMessage): string {
  const a = req.socket.remoteAddress ?? '';
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

async function voterFor(db: TypedDb, code: string, req: IncomingMessage): Promise<{ voterid: number | null; ballotid: number | null }> {
  const find = async () => await db.one<{ voterid: number; ballotid: number }>(
    'SELECT voterid, ballotid FROM Voters WHERE identifier = :code',
    { code },
  );
  let voter = await find();
  if (!voter) {
    await db.run(
      'INSERT INTO Voters(ballotid, identifier, when_cast, ip_addr) VALUES(:ballotid, :code, :now, :ip)',
      { ballotid: BALLOTID, code, now: sqlDateTime(), ip: remoteAddress(req) },
    );
    voter = await find();
  }
  return { voterid: voter?.voterid ?? null, ballotid: voter?.ballotid ?? null };
}

/** The calls that need the session store (who has given the ballot password). */
export function ballotCalls(app: AppContext) {
  const letIn = async (sessionId: string | undefined) => sessionId !== undefined && 'ok-to-vote' in await app.store.load(sessionId);

  const ballotGet = query({
    name: 'ballot.get',
    ready: async (db) => Number(await db.value<string>("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'schema' ORDER BY raceinfoid") ?? 1) >= BALLOTING_SCHEMA,
    input: { password: field.textOr(''), ballot_code: field.optText() },
    async run({ db, settings, session, req, updateSession }, input) {
      if (!publicPhones(settings)) {
        refuse('no-phones', 'Voting on phones is not enabled for this race.', {}, 403);
      }
      const expected = settings.string('ballot_password', '');
      const alreadyLetIn = await letIn(session.session_id);
      if (!alreadyLetIn && expected !== '') {
        const lim = rateLimiter.allow('ballot-pw', clientIp(req), 30, 15 * 60_000);
        if (!lim.ok) refuse('rate-limit', 'Too many password attempts. Please wait a bit and try again.', {}, 429);
      }
      if (!alreadyLetIn && !secretEqual(input.password, expected)) {
        refuse('password', 'Wrong password for ballot');
      }
      await updateSession({ write: { 'ok-to-vote': 1 } });
      /** Award id → how many votes it takes, and this voter's votes. */
      const ballot: Record<string, { max_votes?: number; votes: number[] }> = {};
      if (votingOpen(settings)) {
        const { voterid, ballotid } = await voterFor(db, input.ballot_code ?? session.session_id!, req);
        if (!voterid) refuse('invalid', 'Invalid ballot code');
        for (const row of await db.all<{ awardid: number; depth: number }>(
          'SELECT awardid, depth FROM BallotAwards WHERE ballotid = :ballotid', { ballotid },
        )) {
          ballot[row.awardid] = { max_votes: row.depth, votes: [] };
        }
        for (const row of await db.all<{ awardid: number; racerid: number }>(
          'SELECT awardid, racerid FROM Votes WHERE voterid = :voterid ORDER BY awardid', { voterid },
        )) {
          (ballot[row.awardid] ??= { votes: [] }).votes.push(row.racerid);
        }
      }
      return { ballot };
    },
  });

  const voteCast = action({
    name: 'vote.cast',
    input: { awardid: field.id(), votes: field.json<unknown>() },
    async run({ db, settings, session, req }, input) {
      if (!publicPhones(settings)) {
        refuse('no-phones', 'Voting on phones is not enabled for this race.', {}, 403);
      }
      const lim = rateLimiter.allow('vote-cast', clientIp(req), 120, 15 * 60_000);
      if (!lim.ok) refuse('rate-limit', 'Too many requests. Please wait a bit and try again.', {}, 429);
      if (settings.string('ballot_password', '') !== '' && !await letIn(session.session_id)) {
        refuse('password', 'Open the ballot with its password first');
      }
      if (!votingOpen(settings)) refuse('closed', 'Voting is not open at this time');
      const { voterid } = await voterFor(db, session.session_id!, req);
      if (!voterid) refuse('invalid', 'Invalid ballot code');
      const { awardid } = input;
      if (!await db.one('SELECT 1 FROM Awards WHERE awardid = :awardid', { awardid })) refuse('no-award', 'No such award');
      const votes = input.votes ?? [];
      if (!Array.isArray(votes) || !votes.every((v) => Number.isInteger(Number(v)) && Number(v) > 0)) {
        refuse('bad-input', 'votes should be a list of racer ids');
      }
      const depth = await db.value<number>(
        'SELECT depth FROM BallotAwards WHERE ballotid = :ballotid AND awardid = :awardid', { ballotid: BALLOTID, awardid },
      ) ?? 0;
      if (votes.length > depth) refuse('too-many', 'Too many choices offered');
      await db.run('DELETE FROM Votes WHERE voterid = :voterid AND awardid = :awardid', { voterid, awardid });
      for (const racerid of votes) {
        await db.run('INSERT INTO Votes(awardid, racerid, voterid) VALUES(:awardid, :racerid, :voterid)', { awardid, racerid: Number(racerid), voterid });
      }
      return { votes: votes.map((racerid) => `${voterid} ${awardid} ${Number(racerid)}`) };
    },
  });

  return [ballotGet, voteCast] as const;
}
