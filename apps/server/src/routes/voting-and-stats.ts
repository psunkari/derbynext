// Opening and closing the judges' ballot and its tally, and a summary of the
// race for diagnostics.

import { publicPhones } from '../domain/phones.ts';
import { action, field, query, refuse } from '../calls/define.ts';
import { currentSchema } from '../db/schema.ts';
import { sqlDateTime } from '../db/typed-db.ts';
import { Permission } from '../session/permissions.ts';

export const ballotOpen = action({
  name: 'ballot.open',
  permission: Permission.Judging,
  ready: currentSchema,
  input: { state: field.oneOf(['open', 'closed']) },
  async run({ settings, log }, { state }) {
    if (state === 'open' && !publicPhones(settings)) {
      refuse('no-phones', 'Voting on phones needs everyone’s phones at the race (Plan the Race). Give awards on the Judging page instead.');
    }
    await settings.set('balloting', state);
    log(state === 'open' ? 'Opened voting' : 'Closed voting');
  },
});

export interface BallotTally {
  awardid: number;
  awardname: string;
  recipient: number | null;
  candidates: { score: number; carnumber: number; firstname: string; lastname: string }[];
}

/** The votes so far, award by award, most votes first: for the judges only. */
export const ballotResults = query({
  name: 'ballot.results',
  permission: Permission.Judging,
  ready: currentSchema,
  input: {},
  async run({ db }) {
    const awards: BallotTally[] = [];
    for (const row of await db.all<{
      awardid: number; awardname: string; recipient: number | null; racerid: number;
      score: number; firstname: string; lastname: string; carnumber: number;
    }>(
      'SELECT Votes.awardid, awardname, Awards.racerid AS recipient, Votes.racerid, COUNT(*) AS score,'
      + ' firstname, lastname, carnumber FROM Votes INNER JOIN Awards ON Votes.awardid = Awards.awardid'
      + ' INNER JOIN RegistrationInfo ON Votes.racerid = RegistrationInfo.racerid'
      + ' GROUP BY Votes.awardid, Votes.racerid ORDER BY Awards.sort, Awards.awardid, COUNT(*) DESC',
    )) {
      if (awards.length === 0 || row.awardid !== awards[awards.length - 1].awardid) {
        awards.push({ awardid: row.awardid, awardname: row.awardname, recipient: row.recipient, candidates: [] });
      }
      const { score, carnumber, firstname, lastname } = row;
      awards[awards.length - 1].candidates.push({ score, carnumber, firstname, lastname });
    }
    return { awards };
  },
});

/** Counts and every setting, for diagnosing a race: settings include passwords, so Set Up only. */
export const stats = query({
  name: 'stats',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, session }) {
    const now = Math.floor(Date.now() / 1000);
    const count = async (sql: string) => await db.value<number>(sql) ?? 0;
    return {
      timestamp: { ymd: sqlDateTime(new Date(now * 1000), session.timezone), time: now },
      race_info: Object.fromEntries(
        (await db.all<{ itemkey: string; itemvalue: string | null }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid'))
          .map((r) => [r.itemkey, r.itemvalue]),
      ),
      racers: {
        total: await count('SELECT COUNT(*) FROM RegistrationInfo'),
        passed: await count('SELECT COUNT(*) FROM RegistrationInfo WHERE passedinspection <> 0'),
        racerphoto: await count("SELECT COUNT(*) FROM RegistrationInfo WHERE imagefile IS NOT NULL AND imagefile <> ''"),
        carphoto: await count("SELECT COUNT(*) FROM RegistrationInfo WHERE carphoto IS NOT NULL AND carphoto <> ''"),
      },
      heats: {
        scheduled: await count('SELECT COUNT(*) FROM (SELECT DISTINCT roundid, heat FROM RaceChart)'),
        raced: await count(
          'SELECT COUNT(*) FROM (SELECT DISTINCT roundid, heat FROM RaceChart WHERE completed IS NOT NULL'
          + ' AND (finishtime IS NOT NULL OR finishplace IS NOT NULL))',
        ),
      },
      latest_heat_run: await db.value<string>(
        'SELECT MAX(completed) FROM RaceChart WHERE completed IS NOT NULL AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)',
      ) ?? null,
      voting: {
        n_ballot_awards: await count('SELECT COUNT(*) FROM BallotAwards'),
        n_ballot_unawarded: await count(
          'SELECT COUNT(*) FROM Awards WHERE awardid IN (SELECT awardid FROM BallotAwards) AND (racerid IS NULL OR racerid = 0)',
        ),
        nvotes: await count('SELECT COUNT(*) FROM Votes'),
      },
    };
  },
});

export const votingAndStatsCalls = [ballotOpen, ballotResults, stats] as const;
