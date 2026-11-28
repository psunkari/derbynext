// Pretend racers, and the practice derby: a full rehearsal with pretend
// racers and the simulated timer that puts the race back exactly as it was
// when practice ends. The race is saved beside its database locally, and
// (hosted) in the race's files in the media store, as are the pretend photos.

import { isAbsolute, join, resolve } from 'node:path';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { currentRace } from '../http/race-context.ts';
import { websiteFiles } from '../http/static-files.ts';
import { LocalFiles, type RaceFiles, raceFiles } from '../media/race-files.ts';
import { buildSnapshot } from '../routes/snapshot.ts';
import { restoreSnapshot } from '../routes/snapshot-put.ts';
import { FAKE_NAMES } from './fake-names.ts';
import { Photos } from './photos.ts';
import type { PhotoRepository } from './photos.ts';
import { readPlan } from './plan.ts';
import { checkRacerCap, insertNewRacer } from './racers.ts';

export interface FakeRacerOptions {
  groups: string[];
  perGroup: number;
  /** Groups get perGroup give or take this many. */
  swing?: number;
  checkIn: boolean;
  /** Give each pretend racer a cartoon racer and car picture. */
  photos?: boolean;
  random?: () => number;
}

function absoluteDir(repo: PhotoRepository, cwd: string): string {
  return repo.directory === '' ? cwd : isAbsolute(repo.directory) ? repo.directory : resolve(cwd, repo.directory);
}

function pictures(dir: string): string[] {
  return (websiteFiles().list(`fake-racer-images/${dir}`) ?? []).filter((f) => f.endsWith('.svg'));
}

/** Adds pretend racers; returns the files of the pictures it made. */
export async function makeFakeRacers(db: TypedDb, settings: Settings, cwd: string, o: FakeRacerOptions): Promise<{ racers: number; files: string[] }> {
  const random = o.random ?? Math.random;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const swing = o.swing ?? 2;
  const sizes = o.groups.map(() => Math.max(1, o.perGroup + Math.round((random() * 2 - 1) * swing)));
  await checkRacerCap(db, sizes.reduce((a, b) => a + b, 0));
  const photos = await Photos.load(db, cwd);
  const usePhotos = o.photos !== false && photos.head().status() === 'ok' && photos.car().status() === 'ok';
  const racerPics = usePhotos ? pictures('racers') : [];
  const carPics = usePhotos ? pictures('cars') : [];
  const files: string[] = [];
  let names = [...FAKE_NAMES];
  let racers = 0;
  const firstCar = 1 + Number(await db.value<number>('SELECT MAX(carnumber) FROM RegistrationInfo') ?? 0);
  const base = Math.max(100, Math.ceil(firstCar / 100) * 100);

  for (const [g, group] of o.groups.entries()) {
    const size = sizes[g]!;
    for (let r = 0; r < size; ++r) {
      if (names.length === 0) names = [...FAKE_NAMES];
      const index = Math.floor(random() * names.length);
      const [firstname, ...rest] = names.splice(index, 1)[0]!.split(' ');
      const racerid = await insertNewRacer(db, {
        firstname, lastname: rest.join(' '), carname: '', carnumber: base + g * 100 + r + 1, partition: group,
      }, () => {});
      ++racers;
      if (racerPics.length && carPics.length) {
        const head = join(absoluteDir(photos.head(), cwd), `fake_${racerid}.svg`);
        const car = join(absoluteDir(photos.car(), cwd), `fake_${racerid}.svg`);
        const headPic = websiteFiles().get(`fake-racer-images/racers/${pick(racerPics)}`);
        const carPic = websiteFiles().get(`fake-racer-images/cars/${pick(carPics)}`);
        if (headPic && carPic) {
          await photos.files.write(head, headPic.body, 'image/svg+xml');
          await photos.files.write(car, carPic.body, 'image/svg+xml');
          files.push(head, car);
          await db.run('UPDATE RegistrationInfo SET imagefile = :head, carphoto = :car WHERE racerid = :racerid',
            { head, car, racerid });
        }
      }
      if (o.checkIn) await db.run('UPDATE RegistrationInfo SET passedinspection = 1 WHERE racerid = :racerid', { racerid });
    }
  }
  await settings.set('fake-racers', 1);
  return { racers, files };
}

// The practice derby

export type PracticeState = '' | 'on' | 'done';

export function practiceState(settings: Settings): PracticeState {
  const v = settings.string('derbynext-practice', '');
  return v === 'on' || v === 'done' ? v : '';
}

/** Where the race is kept while practice is on: next to the race's database, or (hosted) in the race's files. */
async function savedRace(db: TypedDb): Promise<{ files: RaceFiles; path: string } | null> {
  const race = currentRace();
  if (race?.folder) return { files: await raceFiles(), path: join(race.folder, 'before-practice.json') };
  const file = await db.file();
  return file ? { files: new LocalFiles(), path: `${file}.before-practice.json` } : null;
}

export class PracticeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function startPractice(db: TypedDb, settings: Settings, cwd: string, random?: () => number): Promise<{ racers: number }> {
  if (practiceState(settings) === 'on') throw new PracticeError('already-on', 'Practice is already on.');
  if (Number(await db.value<number>("SELECT COUNT(*) FROM RaceChart WHERE COALESCE(finishtime, finishplace) IS NOT NULL") ?? 0) > 0) {
    throw new PracticeError('race-started', 'The race has started, so it is too late to practice.');
  }
  const keep = await savedRace(db);
  if (!keep) throw new PracticeError('no-file', 'Practice needs a race saved in a file.');

  const saved = await buildSnapshot(db, cwd, false, false);
  const plan = await readPlan(db, settings);
  const lanes = Math.max(2, settings.integer('lane_count', 0) || plan.lanes);
  const groups = plan.groups.length ? plan.groups.slice(0, 3) : ['Practice'];
  const made = await makeFakeRacers(db, settings, cwd, { groups, perGroup: lanes + 1, swing: 1, checkIn: true, random });
  await keep.files.write(keep.path, Buffer.from(JSON.stringify({ started: new Date().toISOString(), files: made.files, race: saved })),
    'application/json');

  if (settings.integer('lane_count', 0) <= 0) await settings.set('lane_count', lanes);
  await settings.set('simulated-timer', 1);
  await settings.set('derbynext-practice', 'on');
  return { racers: made.racers };
}

export async function endPractice(db: TypedDb, settings: Settings, cwd: string): Promise<void> {
  const saved = await savedRace(db);
  const text = saved ? await saved.files.read(saved.path) : null;
  if (practiceState(settings) !== 'on' || !saved || !text) {
    if (practiceState(settings) === 'on') await settings.set('derbynext-practice', 'done');
    return;
  }
  const kept = JSON.parse(text.toString('utf8')) as { files: string[]; race: string };
  const restored = await restoreSnapshot(db, cwd, kept.race);
  if (!restored.ok) throw new PracticeError('restore', restored.message ?? 'The race could not be put back.');
  for (const f of kept.files) await saved.files.remove(f);
  await settings.set('derbynext-practice', 'done');
  await saved.files.remove(saved.path);
}
