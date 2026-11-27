// Makes a hosted race, approved (development and the site admin; organizers
// ask for races at /account/new-race). Needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES.
//
//   node scripts/hosted-race.ts <slug> [folder] [--owner <email>]
//
// With --owner, that account (made if new) is the race's Owner.
// The race is at /<slug>/, set up as a new local race is (DerbyNet's schema,
// and folders for photos, videos and logs under folder, by default
// ~/DerbyNext/hosted/<slug>).

import { homedir } from 'node:os';
import { join } from 'node:path';
import { hostedAccounts } from '../apps/server/src/accounts/race-access.ts';
import { createHostedRace, hosted } from '../apps/server/src/db/race-db.ts';
import { SLUG_PATTERN } from '../apps/server/src/http/race-context.ts';
import { makeRaceFolder } from '../apps/server/src/routes/setup.ts';

const args = process.argv.slice(2);
const ownerAt = args.indexOf('--owner');
const owner = ownerAt >= 0 ? args.splice(ownerAt, 2)[1] : undefined;
const [slug, folderArg] = args;
if (!hosted()) {
  console.error('Set DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES=<url>.');
  process.exit(2);
}
if (!slug || !SLUG_PATTERN.test(slug)) {
  console.error('Usage: node scripts/hosted-race.ts <slug> [folder]  (slug: 3-40 of a-z, 0-9 and -)');
  process.exit(2);
}
const folder = folderArg ?? join(homedir(), 'DerbyNext', 'hosted', slug);
const made = makeRaceFolder(folder, true);
if ('code' in made) {
  console.error(made.message);
  process.exit(1);
}
const db = await createHostedRace(slug, { settings: made.settings });
console.log(`Made the race at /${slug}/ (folders in ${folder})`);
if (owner) {
  const accounts = hostedAccounts();
  await accounts.grantRole(db.raceId!, await accounts.findOrCreate(owner), 'owner');
  console.log(`${owner} is its Owner`);
}
process.exit(0);
