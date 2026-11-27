// The site admin's answer to race requests (until step 4's admin pages).
// Needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES; DERBYNEXT_PUBLIC_URL makes
// the links in the emails right.
//
//   node scripts/races.ts list [pending|approved|declined]
//   node scripts/races.ts approve <slug> ["note to the Owners"]
//   node scripts/races.ts decline <slug> ["reason, for the Owners"]
//
// The race's Owners hear the answer by email (today: the server log).

import { hostedAccounts } from '../apps/server/src/accounts/race-access.ts';
import { RaceRequests } from '../apps/server/src/accounts/race-requests.ts';
import { hosted } from '../apps/server/src/db/race-db.ts';

const [command, arg, note = ''] = process.argv.slice(2);
if (!hosted()) {
  console.error('Set DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES=<url>.');
  process.exit(2);
}
const requests = new RaceRequests(hostedAccounts());
const origin = (process.env.DERBYNEXT_PUBLIC_URL ?? 'http://localhost').replace(/\/+$/, '');

if (command === 'list') {
  const status = arg as 'pending' | 'approved' | 'declined' | undefined;
  if (status && !['pending', 'approved', 'declined'].includes(status)) {
    console.error('list takes pending, approved or declined');
    process.exit(2);
  }
  const races = await requests.list(status);
  if (!races.length) console.log('No races.');
  for (const r of races) {
    console.log(`${r.slug}  [${r.status}]  ${r.name || '—'}  ${r.date || ''}`);
    if (r.requestedBy) console.log(`    asked by ${r.requestedBy} on ${r.created.toISOString().slice(0, 10)}; club ${r.club || '—'}; racers ${r.expectedRacers ?? '—'}`);
    if (r.note) console.log(`    note: ${r.note}`);
    if (r.decisionNote) console.log(`    answer: ${r.decisionNote}`);
  }
} else if ((command === 'approve' || command === 'decline') && arg) {
  if (!await requests.decide(arg, command === 'approve' ? 'approved' : 'declined', note, origin)) {
    console.error(`There's no race at /${arg}/.`);
    process.exit(1);
  }
  console.log(`/${arg}/ is ${command === 'approve' ? 'approved' : 'declined'}; its Owners were told.`);
} else {
  console.error('Usage: node scripts/races.ts list [status] | approve <slug> [note] | decline <slug> [reason]');
  process.exit(2);
}
process.exit(0);
