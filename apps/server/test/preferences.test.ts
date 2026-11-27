// The preferences file (preferences.php, and Setup's upload) reads back
// what it writes.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sqlitePath } from '../src/app-context.ts';
import { raceDb } from '../src/db/race-db.ts';
import type { TypedDb } from '../src/db/typed-db.ts';
import { dumpPreferences, setPreferences } from '../src/domain/preferences.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';

async function freshRace(root: string, name: string): Promise<TypedDb> {
  const configDir = join(root, name, 'config');
  const dataDir = join(root, name, 'data');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  ensureRace({ configDir, dataDir });
  const env = readInstallation({ cwd: root, configDir, dataDir, timezone: 'UTC' });
  return await raceDb(sqlitePath(env.connection)!);
}

test('preferences: written, read into a new race, and written again the same', async () => {
  const root = mkdtempSync(join(tmpdir(), 'derbynext-prefs-'));
  try {
    const prefs = [
      'GROUP = Lions', '  NTROPHIES = 3', '  SIMPLE SUBGROUP = Lion Den 1', '  SIMPLE SUBGROUP = Lion Den 2', 'ENDGROUP',
      'SIMPLE GROUP = Tigers',
      'AWARD = Best in Show',
      'use-points', 'track-length = 42', 'n-lanes = 6',
      '',
    ].join('\n');
    const a = await freshRace(root, 'a');
    assert.deepEqual(await setPreferences(a, prefs), { ok: true });
    const written = await dumpPreferences(a, '2026-11-21');
    assert.match(written, /^# Preferences written 2026-11-21/);
    for (const line of ['GROUP = Lions', 'NTROPHIES = 3', 'SIMPLE SUBGROUP = Lion Den 1', 'SIMPLE GROUP = Tigers',
      'AWARD = Best in Show', 'use-points', 'track-length = 42', 'n-lanes = 6']) {
      assert.ok(written.includes(line), `missing "${line}" in:\n${written}`);
    }
    const b = await freshRace(root, 'b');
    assert.deepEqual(await setPreferences(b, written), { ok: true });
    assert.equal(await dumpPreferences(b, '2026-11-21'), written);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
