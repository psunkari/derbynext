// The home page checklist: the six steps of a derby, each with where it
// stands and the one thing to do next.

import type { TypedDb } from '../db/typed-db.ts';
import type { Settings } from '../db/settings.ts';
import { estimate, readPlan } from './plan.ts';

export type StepState = 'done' | 'now' | 'later';

export interface StepLink { label: string; href: string }

export interface Step {
  id: 'plan' | 'racers' | 'practice' | 'race' | 'awards' | 'share';
  title: string;
  state: StepState;
  /** One line on where this step stands. */
  status: string;
  /** The one thing to do next. */
  next: StepLink;
  /** Other things people often want from this step. */
  more: StepLink[];
  optional?: boolean;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function count(db: TypedDb, sql: string): Promise<number> {
  try {
    return Number(await db.value<number>(sql) ?? 0);
  } catch {
    return 0;
  }
}

export async function checklist(db: TypedDb, settings: Settings): Promise<Step[]> {
  const plan = await readPlan(db, settings);
  const racers = await count(db, 'SELECT COUNT(*) FROM RegistrationInfo');
  const checkedIn = await count(db, 'SELECT COUNT(*) FROM RegistrationInfo WHERE passedinspection = 1');
  const est = await estimate(db, settings);
  const scheduled = await count(db, 'SELECT COUNT(DISTINCT roundid) FROM RaceChart');
  const practice = settings.string('derbynext-practice', '');
  const raceStarted = est.heatsRun > 0;
  const raceDone = raceStarted && est.heats > 0 && est.heatsRun >= est.heats;
  const awards = await count(db, 'SELECT COUNT(*) FROM Awards');

  const steps: Step[] = [];

  steps.push({
    id: 'plan',
    title: 'Plan the race',
    state: plan.done ? 'done' : 'now',
    status: plan.done
      ? `${plan.event} · ${plural(plan.groups.length, 'group')} · ${plural(plan.lanes, 'lane')}`
      : 'A few questions about your club, groups, track and timer.',
    next: { label: plan.done ? 'Change the plan' : 'Start planning', href: 'plan' },
    more: [{ label: 'Start from last year’s race', href: 'setup' }],
  });

  steps.push({
    id: 'racers',
    title: 'Add and check in racers',
    state: racers > 0 && checkedIn === racers ? 'done' : plan.done ? 'now' : 'later',
    status: racers === 0
      ? 'Share a sign-up link with families, add racers yourself, or bring in a spreadsheet.'
      : `${plural(racers, 'racer')} · ${checkedIn} checked in`,
    next: racers === 0
      ? { label: 'Add racers', href: 'checkin' }
      : { label: checkedIn === racers ? 'See racers' : 'Check in racers', href: 'checkin' },
    more: [
      { label: 'Family sign-up link', href: 'family-signup' },
      { label: 'Check in on phones', href: 'checkin#phones' },
      { label: 'Bring in a spreadsheet', href: 'import?what=roster' },
      { label: 'Photos', href: 'photos' },
      { label: 'Print car tags', href: 'print' },
    ],
  });

  steps.push({
    id: 'practice',
    title: 'Try a practice derby',
    optional: true,
    state: practice === 'done' ? 'done' : practice === 'on' ? 'now' : 'later',
    status: practice === 'on'
      ? 'Practice is on. Nothing you do now is kept.'
      : practice === 'done'
        ? 'Done. Run it again any time.'
        : 'Ten minutes with pretend racers, so race day holds no surprises.',
    next: { label: practice === 'on' ? 'Back to practice' : 'Start practice', href: 'practice' },
    more: [],
  });

  const minutes = est.minutes;
  steps.push({
    id: 'race',
    title: 'Race!',
    state: raceDone ? 'done' : raceStarted || (checkedIn > 0 && plan.done) ? 'now' : 'later',
    status: raceDone
      ? `All ${plural(est.heats, 'heat')} run.`
      : raceStarted
        ? `Heat ${est.heatsRun} of ${est.heats} · about ${est.minutesLeft} min to go`
        : est.heats > 0
          ? `${plural(est.heats, 'heat')}, about ${minutes} min of racing${scheduled ? '' : ' (racing order made when you start)'}.`
          : 'Check in racers first.',
    next: { label: raceStarted ? 'Open the race' : 'Start racing', href: 'coordinator' },
    more: [
      { label: 'Screens', href: 'kiosk-dashboard' },
      { label: 'Judging', href: 'awards?tab=judge' },
      { label: 'Timer', href: 'timer-test' },
    ],
  });

  steps.push({
    id: 'awards',
    title: 'Hand out awards',
    state: raceDone ? 'now' : 'later',
    status: raceDone
      ? `Winners are ready${awards ? `, plus ${plural(awards, 'other award')}` : ''}.`
      : `Speed trophies come from the results${awards ? `; ${plural(awards, 'other award')} set up` : ''}.`,
    next: { label: 'Present awards', href: 'awards' },
    more: [{ label: 'Set up awards', href: 'awards?tab=setup' }],
  });

  steps.push({
    id: 'share',
    title: 'Share the results',
    state: raceDone ? 'now' : 'later',
    status: 'Each family gets their own racer’s results and certificate; you keep the full results.',
    next: { label: 'Share with families', href: 'family-signup' },
    more: [{ label: 'See results', href: 'standings' }, { label: 'Download results', href: 'export' }, { label: 'Certificates', href: 'print' }],
  });

  // While practicing, practice is the step at hand.
  if (practice === 'on') {
    for (const s of steps) if (s.id !== 'practice' && s.id !== 'plan') s.state = 'later';
    return steps;
  }
  // Only one step is "now": the first one not done (practice never blocks).
  let seen = false;
  for (const s of steps) {
    if (s.state === 'done') continue;
    if (s.optional) {
      if (s.state === 'now' && practice !== 'on') s.state = 'later';
      continue;
    }
    s.state = seen ? 'later' : 'now';
    seen = true;
  }
  return steps;
}
