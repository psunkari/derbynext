// The practice derby (domain/practice.ts), and pretend racers for the Sample
// Roster page.

import { action, field, refuse } from '../calls/define.ts';
import { currentSchema } from '../db/schema.ts';
import { endPractice, makeFakeRacers, PracticeError, startPractice } from '../domain/practice.ts';
import { Permission } from '../session/permissions.ts';

const SAMPLE_GROUPS = ['Fake Lions', 'Fake Tigers', 'Fake Wolves', 'Fake Bears', 'Fake Webelos'];

function practiceStep<T>(step: () => T): T {
  try {
    return step();
  } catch (err) {
    if (err instanceof PracticeError) refuse(err.code, err.message);
    throw err;
  }
}

export const practiceStart = action({
  name: 'practice.start',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, settings, session, log }) {
    const { racers } = await practiceStep(async () => await startPractice(db, settings, session.cwd));
    log('Started a practice derby');
    return { racers };
  },
});

export const practiceEnd = action({
  name: 'practice.end',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: {},
  async run({ db, settings, session, log }) {
    await practiceStep(async () => await endPractice(db, settings, session.cwd));
    log('Ended the practice derby; the race is back as it was');
  },
});

export const racerFake = action({
  name: 'racer.fake',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { ngroups: field.int(1), racers_per_group: field.int(5), check_in: field.bool(false) },
  async run({ db, settings, session }, input) {
    const ngroups = Math.min(10, Math.max(1, input.ngroups));
    const perGroup = Math.min(20, Math.max(1, input.racers_per_group));
    const groups = Array.from({ length: ngroups }, (_, g) => SAMPLE_GROUPS[g] ?? `Fake Group ${g + 1}`);
    return { racers: (await makeFakeRacers(db, settings, session.cwd, { groups, perGroup, checkIn: input.check_in })).racers };
  },
});

export const practiceCalls = [practiceStart, practiceEnd, racerFake] as const;
