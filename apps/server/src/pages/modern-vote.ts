// /vote: the ballot. Open to anyone (a password may be set in Judging);
// voters pick an award, then up to so many cars. Cars are shown by number
// and photo, not by name.

import type { AppContext } from '../app-context.ts';
import { TypedDb } from '../db/typed-db.ts';
import { allAwards, awardEligibility } from '../domain/awards.ts';
import { Photos, RENDER_WORKING } from '../domain/photos.ts';
import type { Router } from '../http/router.ts';
import { publicPhones, votingOpen } from '../domain/phones.ts';
import { registerModernPage } from './modern-page.ts';
import type { PageContext } from './pages.ts';

export interface BallotProps {
  open: boolean;
  /** False at a race that doesn't use the audience's phones: no ballot at all */
  phones: boolean;
  subgroups: boolean;
  awards: { awardid: number; name: string; classids: number[]; rankids: number[] }[];
  cars: { racerid: number; carnumber: string; classid: number; group: string; rankid: number; subgroup: string;
    thumb: string | null; photo: string | null }[];
}

export async function ballotProps(ctx: PageContext): Promise<BallotProps> {
  // No phones at this race, or voting not open yet: show no cars
  if (!publicPhones(ctx.settings)) return { open: false, phones: false, subgroups: false, awards: [], cars: [] };
  if (!votingOpen(ctx.settings)) return { open: false, phones: true, subgroups: false, awards: [], cars: [] };
  const db = ctx.db;
  const eligibility = await awardEligibility(db);
  const cars = (await Photos.load(db, ctx.cwd)).car();
  const working = cars.lookupOrAny(RENDER_WORKING)!;
  const thumbnails = cars.lookup('200x200') ?? working;
  const racers = await db.all<{ racerid: number; carnumber: number | string | null; classid: number; class: string;
    rankid: number; rank: string; carphoto: string | null }>(
    'SELECT racerid, carnumber, RegistrationInfo.classid, class, RegistrationInfo.rankid, rank, carphoto'
    + ' FROM RegistrationInfo INNER JOIN Classes ON Classes.classid = RegistrationInfo.classid'
    + ' INNER JOIN Ranks ON Ranks.rankid = RegistrationInfo.rankid'
    + ' WHERE passedinspection = 1 AND exclude = 0 ORDER BY carnumber, lastname, firstname',
  );
  return {
    open: votingOpen(ctx.settings),
    phones: true,
    subgroups: ctx.settings.boolean('use-subgroups'),
    awards: (await allAwards(db, false)).map((award) => {
      const { classids, rankids } = eligibility(award);
      return { awardid: Number(award.awardid), name: award.awardname, classids: classids.map(Number), rankids: rankids.map(Number) };
    }),
    cars: racers.map((r) => ({
      racerid: r.racerid,
      carnumber: String(r.carnumber ?? ''),
      classid: r.classid,
      group: r.class,
      rankid: r.rankid,
      subgroup: r.rank,
      thumb: r.carphoto ? '/' + thumbnails.renderUrl(r.carphoto) : null,
      photo: r.carphoto ? '/' + working.urlForFile(r.carphoto, r.racerid) : null,
    })),
  };
}

export function registerVotePage(router: Router, app: AppContext): void {
  registerModernPage(router, app, {
    path: '/vote',
    title: 'Vote',
    heading: 'Award Ballot',
    root: 'dn-vote-root',
    bare: true,
    props: ballotProps,
  });
}
