// Native derbynext.json configuration and one-time import of legacy DerbyNet
// .inc config files (with scrypt password hashing and empty-password preservation).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPasswordHash, verifyPassword } from '../src/session/password.ts';
import type { Environment } from '../src/session/node-sessions.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation, upgradeDatabaseName } from '../src/setup/installation.ts';

const website = fileURLToPath(new URL('../../../website', import.meta.url));

interface ExpectedRole {
  name: string;
  plainPassword: string;
  permissions: number;
  interactive: boolean;
}

const DEFAULT_ROLES: ExpectedRole[] = [
  { name: '', plainPassword: '', permissions: 1, interactive: true },
  { name: 'Timer', plainPassword: '', permissions: 4096, interactive: false },
  { name: 'Photo', plainPassword: 'flashbulb', permissions: 8192, interactive: false },
  { name: 'RaceCrew', plainPassword: 'murphy', permissions: 8687, interactive: true },
  { name: 'RaceCoordinator', plainPassword: 'doyourbest', permissions: -1, interactive: true },
];

interface CaseExpected extends Omit<Environment, 'cwd' | 'configdir' | 'configdir_raw' | 'roles'> {
  roles: ExpectedRole[];
}

const CASES: Record<string, { database?: string; roles?: string; expected: CaseExpected }> = {
  'no config at all': {
    expected: {
      roles: [{ name: '', plainPassword: '', permissions: -1, interactive: true }],
      post_setup_role: null,
      configured: false,
      connection: null,
      homedir: null,
      timezone: 'UTC',
      default_database_directory: '',
    },
  },
  'hand-edited': {
    database: `<?php
// A race kept on a USB stick
$homedir = "/media/derby/2026";  # trailing comment
$db_connection_string = 'sqlite:' . '/media/derby/2026/race.sqlite';
$db = new PDO($db_connection_string, '', '', array());
?>`,
    roles: `<?php
/* Roles for the pack */
$roles = [
  '' => ['password' => '', 'permissions' => VIEW_RACE_RESULTS_PERMISSION | VIEW_AWARDS_PERMISSION],
  'Kiosk' => array('password' => 'k\\'s', 'permissions' => 0, 'interactive' => 0),
  'Boss' => array('password' => "tab\\tbed", 'permissions' => -1, 'interactive' => true),
  42 => array('permissions' => '7'),
];
$post_setup_role = 'Boss';
`,
    expected: {
      roles: [
        { name: '', plainPassword: '', permissions: 3, interactive: true },
        { name: 'Kiosk', plainPassword: "k's", permissions: 0, interactive: false },
        { name: 'Boss', plainPassword: 'tab\tbed', permissions: -1, interactive: true },
        { name: '42', plainPassword: '', permissions: 7, interactive: true },
      ],
      post_setup_role: 'Boss',
      configured: false,
      connection: 'sqlite:/media/derby/2026/race.sqlite',
      homedir: '/media/derby/2026',
      timezone: 'UTC',
      default_database_directory: '',
    },
  },
  'old-style database line': {
    database: "<?php\n$db = new PDO('sqlite:/nowhere/at/all/race.sqlite');\n$homedir = false;\n?>",
    expected: {
      roles: [{ name: '', plainPassword: '', permissions: -1, interactive: true }],
      post_setup_role: null,
      configured: false,
      connection: null,
      homedir: null,
      timezone: 'UTC',
      default_database_directory: '',
    },
  },
};

test('reads derbynext.json and imports legacy .inc config files with scrypt hashes', () => {
  const root = mkdtempSync(join(tmpdir(), 'derbynext-install-'));
  try {
    const madeDir = join(root, 'made');
    const racesDir = join(root, 'races');
    const made = ensureRace({ configDir: madeDir, dataDir: racesDir, now: new Date(2026, 10, 18) });
    assert.ok(made.created);
    if (!made.created) return;

    const configs: [string, string, string | undefined, Omit<Environment, 'cwd' | 'roles'> & { roles: ExpectedRole[] }][] = [[
      'first run',
      madeDir,
      racesDir,
      {
        roles: DEFAULT_ROLES,
        post_setup_role: 'RaceCoordinator',
        configured: true,
        connection: 'sqlite:' + made.database,
        homedir: made.folder,
        configdir: realpathSync(madeDir),
        configdir_raw: madeDir,
        timezone: 'UTC',
        default_database_directory: realpathSync(racesDir),
      },
    ]];
    for (const [name, spec] of Object.entries(CASES)) {
      const dir = join(root, name.replace(/\W/g, '-'));
      mkdirSync(dir);
      if (spec.database) writeFileSync(join(dir, 'config-database.inc'), spec.database);
      if (spec.roles) writeFileSync(join(dir, 'config-roles.inc'), spec.roles);
      configs.push([
        name,
        dir,
        undefined,
        {
          ...spec.expected,
          configdir: realpathSync(dir),
          configdir_raw: dir,
        },
      ]);
    }
    for (const [name, dir, dataDir, expected] of configs) {
      const node = readInstallation({ cwd: website, configDir: dir, dataDir, timezone: 'UTC' });
      assert.equal(node.roles.length, expected.roles.length, `${name}: role count`);
      for (let i = 0; i < expected.roles.length; i++) {
        const actualRole = node.roles[i]!;
        const expectedRole = expected.roles[i]!;
        assert.equal(actualRole.name, expectedRole.name, `${name}: role name`);
        assert.equal(actualRole.permissions, expectedRole.permissions, `${name}: role permissions`);
        assert.equal(actualRole.interactive, expectedRole.interactive, `${name}: role interactive`);
        assert.ok(isPasswordHash(actualRole.passwordHash), `${name}: password should be scrypt hash or empty`);
        assert.equal(verifyPassword(expectedRole.plainPassword, actualRole.passwordHash), true, `${name}: password verifies`);
        if (expectedRole.plainPassword === '') {
          assert.equal(actualRole.passwordHash, '', `${name}: empty password stays empty`);
        } else {
          assert.notEqual(actualRole.passwordHash, expectedRole.plainPassword, `${name}: non-empty password is hashed`);
        }
      }
      assert.deepEqual(
        { ...node, cwd: undefined, roles: undefined },
        { ...expected, cwd: undefined, roles: undefined },
        name,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an existing derbynet.sqlite3 is renamed to derbynext.sqlite at start-up', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'derbynext-rename-')));
  try {
    const configDir = join(root, 'config');
    const race = join(root, '2025', 'Pack 1');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(race, { recursive: true });
    writeFileSync(join(race, 'derbynet.sqlite3'), 'db');
    writeFileSync(join(race, 'derbynet.sqlite3-wal'), 'wal');
    writeFileSync(join(configDir, 'derbynext.json'), JSON.stringify({
      version: 1, connection: `sqlite:${join(race, 'derbynet.sqlite3')}`, homedir: race, roles: [], post_setup_role: null,
    }));
    const options = { cwd: website, configDir, timezone: 'UTC' };
    assert.equal(upgradeDatabaseName(options), join(race, 'derbynext.sqlite'));
    assert.ok(existsSync(join(race, 'derbynext.sqlite')) && existsSync(join(race, 'derbynext.sqlite-wal')));
    assert.ok(!existsSync(join(race, 'derbynet.sqlite3')));
    assert.equal(readInstallation(options).connection, `sqlite:${join(race, 'derbynext.sqlite')}`);
    assert.equal(upgradeDatabaseName(options), undefined, 'nothing to do the second time');

    // Other names are left alone
    writeFileSync(join(configDir, 'derbynext.json'), JSON.stringify({
      version: 1, connection: `sqlite:${join(race, 'custom.sqlite')}`, homedir: race, roles: [], post_setup_role: null,
    }));
    assert.equal(upgradeDatabaseName(options), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
