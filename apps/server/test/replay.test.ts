// A long recorded session (DerbyNet's own test suite: set-up, rosters,
// photos, check-in, scheduling, racing with timer messages, awards,
// kiosks, ballots, snapshots and more) replayed against DerbyNext. Every
// reply and the final database must match what DerbyNext gave when the
// recording was last made (fixtures/replay/), so any change in behaviour
// shows up here. A deliberate change means recording again:
//
//   node apps/server/test/record-replay.ts
//
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Settings } from '../src/db/settings.ts';
import { postgresUrl, raceDb } from '../src/db/race-db.ts';
import { StandingsOracle } from '../src/domain/standings.ts';
import { dumpDb, fixturesDir, replay, replayDbPath, replayMediaRoot, replayRaceKey, startServer, stopServer } from './replay-harness.ts';
import type { Exchange } from './replay-harness.ts';

const onPostgres = postgresUrl() !== undefined;

before(startServer);
after(stopServer);

test('the recorded session replays with the same replies and final database', async () => {
  const exchanges = gunzipSync(readFileSync(join(fixturesDir, 'requests.jsonl.gz'))).toString('utf8').trimEnd().split('\n')
    .map((line) => JSON.parse(line) as Exchange);
  assert.ok(exchanges.length > 6000, `expected the whole recording, got ${exchanges.length}`);
  const diffs: string[] = [];
  const timedOut = new Set<string>();
  await replay(exchanges, (i, e, status, reply) => {
    if (status !== e.status) diffs.push(`#${i} ${e.method} ${e.url}: status ${e.status} vs ${status}`);
    else if (e.reply && reply && JSON.stringify(e.reply) !== JSON.stringify(reply)) {
      // Rescheduling gives up after a time limit; once it has, that round's later replies may differ
      const round = e.url.includes('schedule.reschedule') ? /roundid=(\d+)/.exec('text' in (e.body ?? {}) ? (e.body as { text: string }).text : '')?.[1] ?? '' : '';
      const recorded = 'text' in e.reply ? e.reply.text : '';
      const got = 'text' in reply ? reply.text : '';
      if (round && (timedOut.has(round) || (/-timed-out": true/.test(recorded) && /-timed-out": true/.test(got)))) {
        timedOut.add(round);
        return;
      }
      const xl = recorded.split('\n');
      const yl = got.split('\n');
      const at = xl.findIndex((l, j) => l !== yl[j]);
      diffs.push(`#${i} ${e.method} ${e.url}: ${'sha256' in e.reply ? 'binary reply differs'
        : `reply differs at line ${at + 1}\n  - ${(xl[at] ?? '').slice(0, 160)}\n  + ${(yl[at] ?? '').slice(0, 160)}`}`);
    }
    return diffs.length < 10;
  });
  assert.deepEqual(diffs, [], `Replies that changed:\n${diffs.join('\n')}`);

  const expected = JSON.parse(gunzipSync(readFileSync(join(fixturesDir, 'database.json.gz'))).toString('utf8')) as Record<string, string[]>;
  const actual = await dumpDb(replayDbPath, replayDbPath, replayMediaRoot);
  const dbDiffs: string[] = [];
  const lower = (d: Record<string, string[]>) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k.toLowerCase(), v]));
  const [want, got] = onPostgres ? [lower(expected), lower(actual)] : [expected, actual];
  for (const table of new Set([...Object.keys(want), ...Object.keys(got)])) {
    const ra = want[table];
    const rb = got[table];
    // Hosted, every race has every table: one SQLite makes when first needed is there, empty
    if (onPostgres && !ra && rb?.length === 0) continue;
    if (!ra || !rb) {
      dbDiffs.push(`table ${table}: missing in ${ra ? 'replay' : 'recording'}`);
      continue;
    }
    const onlyA = ra.filter((x) => !rb.includes(x));
    const onlyB = rb.filter((x) => !ra.includes(x));
    if (onlyA.length || onlyB.length || ra.length !== rb.length) {
      dbDiffs.push(`table ${table}: ${ra.length} vs ${rb.length} rows (- ${onlyA[0] ?? ''} / + ${onlyB[0] ?? ''})`);
    }
  }
  assert.deepEqual(dbDiffs, [], `Database differences:\n${dbDiffs.join('\n')}`);

  const finalDb = await raceDb(replayRaceKey());
  assert.ok(Array.isArray((await StandingsOracle.load(finalDb, await Settings.load(finalDb))).resultSummary));
});
