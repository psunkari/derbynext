// Runs one pass of the hosted 30-day data retention job (Cloud Scheduler / cron).
// Needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES; optional: --today YYYY-MM-DD.
//
//   node scripts/retention.ts [--today YYYY-MM-DD]

import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultMailer } from '../apps/server/src/accounts/accounts.ts';
import { runRetentionJob } from '../apps/server/src/accounts/retention.ts';
import { hosted } from '../apps/server/src/db/race-db.ts';
import { mediaStore } from '../apps/server/src/media/object-store.ts';

if (!hosted()) {
  console.error('Set DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES=<url>.');
  process.exit(2);
}

const todayIdx = process.argv.indexOf('--today');
const today = todayIdx >= 0 ? process.argv[todayIdx + 1] : undefined;
const origin = (process.env.DERBYNEXT_PUBLIC_URL ?? 'http://localhost').replace(/\/+$/, '');
const dataDir = process.env.DERBYNEXT_DATA_DIR || join(homedir(), '.local', 'share', 'derbynext');
const store = mediaStore(dataDir);
const mailer = defaultMailer();

const result = await runRetentionJob({ store, mailer, origin, today });
console.log(JSON.stringify(result));
process.exit(0);
