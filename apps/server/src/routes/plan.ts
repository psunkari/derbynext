// Saving the race plan (domain/plan.ts) from the Plan page.

import { action, field, refuse } from '../calls/define.ts';
import { currentSchema } from '../db/schema.ts';
import { applyPlan, clubByKey } from '../domain/plan.ts';
import { raceForSlug, setRaceDate, setRaceTimeZone } from '../db/race-db.ts';
import { currentRace, validTimeZone } from '../http/race-context.ts';
import { Permission } from '../session/permissions.ts';

function validYmd(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

export const planSave = action({
  name: 'plan.save',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {
    club: field.textOr(''),
    event: field.optText(),
    lanes: field.int(0),
    timer: field.oneOf(['this-computer', 'browser', 'none'], 'this-computer'),
    /** One group per line, in racing order. */
    groups: field.textOr(''),
    runs: field.int(1),
    scoring: field.oneOf(['times', 'points'], 'times'),
    group_trophies: field.int(3),
    overall_trophies: field.int(3),
    /** One award per line; left out, the plan's awards stay as they are. */
    design_awards: field.optText(),
    /** Whose phones reach DerbyNext at the race; left out, as it is. */
    phones: field.optText(),
    /** How racer names appear on screens and standings ('initial' or 'full'); left out, as it is. */
    name_style: field.optText(),
    /** Hosted: the race's time zone (an IANA name); left out, as it is. */
    time_zone: field.optText(),
    /** Hosted: the race's date (YYYY-MM-DD, or '' to clear); left out, as it is. */
    race_date: field.optText(),
  },
  async run({ db, settings, log }, input) {
    const club = clubByKey(input.club);
    const groups = input.groups.split(/\r?\n/).map((g) => g.trim()).filter(Boolean);
    if (groups.length === 0) refuse('no-groups', 'Add at least one group of racers.');
    if (input.lanes < 1 || input.lanes > 12) refuse('lanes', 'The track needs 1 to 12 lanes.');
    const race = currentRace();
    if (race && input.time_zone !== undefined && !validTimeZone(input.time_zone)) refuse('time-zone', 'Choose the time zone the race is in.');
    const raceDate = input.race_date?.trim();
    if (race && raceDate !== undefined && raceDate !== '' && !validYmd(raceDate)) {
      refuse('race-date', 'Enter a valid race date (YYYY-MM-DD).');
    }
    const { added, removed, kept } = await applyPlan(db, settings, {
      club: club.key,
      event: input.event ?? club.event,
      lanes: input.lanes,
      // Hosted, a timer can't be plugged into the server: the Browser Timer instead
      timer: race && input.timer === 'this-computer' ? 'browser' : input.timer,
      groups,
      runsPerLane: input.runs,
      scoring: input.scoring,
      groupTrophies: input.group_trophies,
      overallTrophies: input.overall_trophies,
      designAwards: input.design_awards?.split('\n').filter(Boolean),
      phones: input.phones === 'everyone' || input.phones === 'ours' ? input.phones : undefined,
      nameStyle: input.name_style === 'initial' || input.name_style === 'full' ? input.name_style : undefined,
    });
    if (race && input.time_zone !== undefined) {
      const hostedRace = await raceForSlug(race.slug);
      if (hostedRace && hostedRace.timeZone !== input.time_zone) await setRaceTimeZone(hostedRace.id, input.time_zone);
    }
    if (race && raceDate !== undefined) {
      await setRaceDate(race.id!, raceDate || null);
    }
    log(`Saved the plan: ${groups.length} group${groups.length === 1 ? '' : 's'}, ${input.lanes} lanes`);
    return { added, removed, kept };
  },
});

export const planCalls = [planSave] as const;
