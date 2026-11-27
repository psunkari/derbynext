// Where a test's server serves its race: the top of the site locally, or,
// with DERBYNEXT_HOSTED=1, /<slug>/ of a hosted race made from the test's
// race file (which raceDb(file) then opens too, so tests read and write the
// race the server uses). Make the race before the test first opens the file.

import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createHostedRace, hosted } from '../src/db/race-db.ts';

// Tests sign in with the local role passwords, hosted too (test/accounts.test.ts checks they're off otherwise)
process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS ??= '1';

/** Hosted: makes a race from the race file and returns its address path ("/<slug>/"); locally "/". */
export async function racePathFor(file: string): Promise<string> {
  if (!hosted()) return '/';
  const slug = `test-${randomBytes(6).toString('hex')}`;
  // The server's hosted race folders are under its data folder, where the test's race (<data>/<year>/<name>/) is
  await createHostedRace(slug, { fromFile: file, folder: join(dirname(dirname(dirname(file))), 'hosted', slug) });
  return `/${slug}/`;
}

/** The base URL (ending in "/") of the race at file, on the server at origin (no trailing slash). */
export async function raceBase(origin: string, file: string): Promise<string> {
  return origin + await racePathFor(file);
}
