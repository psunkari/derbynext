// Records the replay session again (fixtures/replay/), after a deliberate
// change in what DerbyNext replies or stores:
//
//   node --disable-warning=ExperimentalWarning apps/server/test/record-replay.ts
//
// It sends the recorded requests to today's DerbyNext and keeps its replies
// and final database as the new expected ones. Look over `git diff --stat`
// and run the tests after: a recording only says what DerbyNext does now.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dumpDb, fixturesDir, replay, replayDbPath, replayMediaRoot, startServer, stopServer } from './replay-harness.ts';
import type { Exchange } from './replay-harness.ts';

const file = join(fixturesDir, 'requests.jsonl.gz');
const exchanges = gunzipSync(readFileSync(file)).toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Exchange);
await startServer();
try {
  await replay(exchanges, (_i, e, status, reply) => {
    e.status = status;
    if (e.reply && reply) e.reply = reply;
  });
  writeFileSync(file, gzipSync(exchanges.map((e) => JSON.stringify(e)).join('\n') + '\n', { level: 9 }));
  writeFileSync(join(fixturesDir, 'database.json.gz'),
    gzipSync(JSON.stringify(await dumpDb(replayDbPath, replayDbPath, replayMediaRoot), null, 1), { level: 9 }));
  console.log(`Recorded ${exchanges.length} exchanges and the final database in ${fixturesDir}`);
} finally {
  stopServer();
}
