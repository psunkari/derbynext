// First run: a race folder, database and config files appear when none exist.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { EXPECTED_SCHEMA_VERSION } from '../src/db/sql-scripts.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';

const website = fileURLToPath(new URL('../../../website', import.meta.url));

test('makes a ready race once, then leaves it alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'derbynext-first-run-'));
  try {
    const options = { configDir: join(root, 'config'), dataDir: join(root, 'races'), now: new Date(2026, 10, 18) };
    const made = ensureRace(options);
    assert.equal(made.created, true);
    if (!made.created) return;
    assert.equal(made.folder, join(root, 'races', '2026', 'Pinewood Derby'));
    for (const sub of ['racers', 'cars', 'videos', 'logs', 'imagery']) assert.ok(existsSync(join(made.folder, sub)), sub);

    const db = new DatabaseSync(made.database);
    const setting = (key: string) => (db.prepare('SELECT itemvalue FROM RaceInfo WHERE itemkey = ?').get(key) as { itemvalue: string } | undefined)?.itemvalue;
    assert.equal(Number(setting('schema')), EXPECTED_SCHEMA_VERSION);
    assert.equal(setting('photo-directory'), join(made.folder, 'racers'));
    assert.equal(setting('car-photo-directory'), join(made.folder, 'cars'));
    const count = (db.prepare('SELECT COUNT(*) AS count FROM RegistrationInfo').get() as { count: number }).count;
    assert.equal(count, 0);
    db.close();

    // derbynext.json is readable and valid.
    const env = readInstallation({ cwd: website, configDir: options.configDir, dataDir: options.dataDir, timezone: 'UTC' });
    assert.equal(env.configured, true);
    assert.equal(env.homedir, made.folder);
    assert.equal(env.connection, 'sqlite:' + made.database);
    assert.equal(env.post_setup_role, 'RaceCoordinator');

    const config = readFileSync(join(options.configDir, 'derbynext.json'), 'utf8');
    assert.deepEqual(ensureRace(options), { created: false });
    assert.equal(readFileSync(join(options.configDir, 'derbynext.json'), 'utf8'), config);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a race folder without a config is used again, data and all', () => {
  const root = mkdtempSync(join(tmpdir(), 'derbynext-first-run-'));
  try {
    const options = { configDir: join(root, 'config'), dataDir: join(root, 'races'), now: new Date(2026, 10, 18) };
    const first = ensureRace(options);
    assert.equal(first.created, true);
    if (!first.created) return;
    const db = new DatabaseSync(first.database);
    db.exec("INSERT INTO RegistrationInfo(firstname, lastname, carnumber, classid, rankid, partitionid) VALUES('Keep', 'Me', 101, 1, 1, 1)");
    db.close();

    // The config goes (a first run stopped before writing it, or someone deleted it)
    rmSync(options.configDir, { recursive: true });
    const again = ensureRace(options);
    assert.equal(again.created, true);
    if (!again.created) return;
    assert.equal(again.reused, true);
    assert.equal(again.folder, first.folder);
    const kept = new DatabaseSync(again.database);
    const racers = kept.prepare('SELECT firstname FROM RegistrationInfo').all() as { firstname: string }[];
    assert.deepEqual(racers.map((r) => r.firstname), ['Keep']);
    kept.close();
    assert.equal(ensureRace(options).created, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
