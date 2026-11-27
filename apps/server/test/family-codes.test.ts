// Family codes on check-in cards: a parent types the code on the sign-up
// page and sees their racer, whatever address the server has on race day.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TypedDb } from '../src/db/typed-db.ts';
import { familyCode, familyFromCode, normalizeCode, racerForCode } from '../src/domain/families.ts';
import { printContext } from '../src/printables/context.ts';
import { RecordingSurface } from '../src/printables/recording-surface.ts';
import { renderDocument } from '../src/printables/render.ts';
import { website } from '../../../scripts/tools/print-sample-race.ts';
import { startRaceServer } from './race-server.ts';
import type { RaceServer } from './race-server.ts';

let race: RaceServer;

before(async () => {
  race = await startRaceServer('derbynext-family-codes-');
  await race.exec(`INSERT INTO Classes (classid, class, sortorder) VALUES (1, 'Lions', 1) ON CONFLICT DO NOTHING;
    INSERT INTO Ranks (rankid, rank, classid, sortorder) VALUES (1, 'Lions', 1, 1) ON CONFLICT DO NOTHING;
    INSERT INTO Partitions (partitionid, name, rankid, sortorder) VALUES (1, 'Lions', 1, 1) ON CONFLICT DO NOTHING`);
  await race.exec(`INSERT INTO RegistrationInfo (racerid, carnumber, lastname, firstname, classid, rankid, partitionid)
    VALUES (1, 101, 'Brontë', 'Zoë', 1, 1, 1), (2, 102, 'O''Neil', 'Seán', 1, 1, 1), (3, 103, 'Nguyễn', 'Văn An', 1, 1, 1)`);
  // This race uses families' phones, and family codes
  const phones = await fetch(new URL('api/actions/phones.set', race.baseUrl), {
    method: 'POST', headers: { cookie: await race.coordinator(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ everyone: '1' }),
  });
  assert.equal(phones.status, 200);
  await familyCodes(true);
});

/** The organizer's switch on the Families page. */
async function familyCodes(on: boolean): Promise<boolean> {
  const res = await fetch(new URL('api/actions/signup.codes', race.baseUrl), {
    method: 'POST', headers: { cookie: await race.coordinator(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ on: on ? '1' : '0' }),
  });
  assert.equal(res.status, 200);
  return ((await res.json()) as { on: boolean }).on;
}

after(async () => {
  await race?.close();
});

async function withDb<T>(f: (db: TypedDb) => Promise<T> | T): Promise<T> {
  return await f(await race.db());
}

test('each racer has its own short code, the same every time it is printed', async () => {
  await withDb(async (db) => {
    const codes = await Promise.all([1, 2, 3].map((id) => familyCode(db, id)));
    for (const code of codes) assert.match(code, /^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/);
    assert.equal(new Set(codes).size, 3);
    assert.deepEqual(await Promise.all([1, 2, 3].map((id) => familyCode(db, id))), codes);
    assert.equal(await racerForCode(db, codes[1]!.toLowerCase().replace('-', ' ')), 2);
    assert.equal(normalizeCode('K7Q-4P0'), null, '0 is not in the alphabet');
    assert.equal(await racerForCode(db, 'not a code'), null);
  });
});

test("a code joins the racer's family, or brings the racer into this browser's family", async () => {
  await withDb(async (db) => {
    const family = (await familyFromCode(db, await familyCode(db, 1), null))!;
    assert.match(family, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(await familyFromCode(db, await familyCode(db, 1), null), family, 'the same family again');
    // A sibling brought to the door joins the family already on this phone
    assert.equal(await familyFromCode(db, await familyCode(db, 2), family), family);
    let unused = '';
    for (const c of ['AAAAAA', 'BBBBBB', 'CCCCCC']) if (await racerForCode(db, c) === null) { unused = c; break; }
    assert.equal(await familyFromCode(db, unused, family), null, "a code that is no racer's");
  });
});

test('the sign-up page takes a code and shows the racer, then limits wrong guesses', async () => {
  const code = await withDb(async (db) => await familyCode(db, 3));
  const res = await fetch(new URL(`api/signup?code=${encodeURIComponent(code)}`, race.baseUrl));
  assert.equal(res.status, 200);
  const body = await res.json() as { racers: { firstname: string }[] };
  assert.deepEqual(body.racers.map((r) => r.firstname), ['Văn An']);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('dn_family='));
  assert.ok(cookie, 'the family cookie');

  // The cookie alone brings the racer back, sign-up open or not
  const again = await fetch(new URL('api/signup', race.baseUrl), { headers: { cookie: cookie.split(';')[0]! } });
  assert.equal(again.status, 200);

  const wrong = await withDb(async (db) => {
    // A code that is no racer's
    for (const c of ['AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD']) if (await racerForCode(db, c) === null) return c;
    throw new Error('no unused code');
  });
  for (let i = 0; i < 10; i++) {
    const miss = await fetch(new URL(`api/signup?code=${wrong}`, race.baseUrl));
    assert.equal(miss.status, 404);
  }
  const blocked = await fetch(new URL(`api/signup?code=${encodeURIComponent(code)}`, race.baseUrl));
  assert.equal(blocked.status, 429, 'even a right code waits after ten wrong ones');
});

test('check-in cards carry the family code, and a QR link only when the address is fixed', async () => {
  const raw = await race.db();
  try {
    const configDir = join(race.workDir, 'print-config');
    mkdirSync(configDir, { recursive: true });
    const site = {
      db: raw, cwd: website, homedir: null, configDirAsGiven: 'local', timezone: 'America/Los_Angeles', configDir,
      readAsset: (p: string) => { try { return readFileSync(join(website, p)); } catch { return undefined; } },
    };
    const card = async () => {
      const surface = new RecordingSurface();
      const result = await renderDocument(await printContext(site), surface, 'racer', 'CheckInCardDocument',
        new URLSearchParams({ ids: '1', walkins: '1' }));
      assert.ok('pdf' in result);
      const events = surface.pages.flatMap((p) => p.events);
      return { texts: events.flatMap((e) => (e.kind === 'text' ? [e.text] : [])), paths: events.filter((e) => e.kind === 'path').length };
    };
    const code = await familyCode(raw, 1);
    assert.equal((await (await printContext(site)).familyLink(1)).url, null, 'no address fixed');
    const plain = await card();
    assert.ok(plain.texts.includes(code), plain.texts.join(' | '));
    assert.equal(plain.texts.filter((t) => t === 'Family code').length, 1, 'the walk-in blank has none');

    writeFileSync(join(configDir, 'config-url'), 'https://derby.pack153.org/\n');
    assert.equal((await (await printContext(site)).familyLink(1)).url, `https://derby.pack153.org/signup?code=${code.replace('-', '')}`);
    const linked = await card();
    assert.ok(linked.texts.includes(code));
    assert.ok(linked.paths > plain.paths + 100, 'a QR code is drawn');
  } finally {
  }
});

test('with family codes off: no code on cards, no code entry, no Welcome QR after sign-up', async () => {
  await familyCodes(false);
  try {
    const code = await withDb(async (db) => await familyCode(db, 1));
    const refused = await fetch(new URL(`api/signup?code=${code.replace('-', '')}`, race.baseUrl));
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as { error: string }).error, 'codes-off');

    const welcome = await (await fetch(new URL('api/kiosk/welcome', race.baseUrl))).json() as { signup: string | null };
    assert.equal(welcome.signup, null, 'sign-up is closed and codes are off');

    const raw = await race.db();
    try {
      const site = {
        db: raw, cwd: website, homedir: null, configDirAsGiven: 'local', timezone: 'America/Los_Angeles',
        readAsset: (p: string) => { try { return readFileSync(join(website, p)); } catch { return undefined; } },
      };
      const surface = new RecordingSurface();
      const result = await renderDocument(await printContext(site), surface, 'racer', 'CheckInCardDocument',
        new URLSearchParams({ ids: '1', options: JSON.stringify({ family_code: true }) }));
      assert.ok('pdf' in result);
      const texts = surface.pages.flatMap((p) => p.events).flatMap((e) => (e.kind === 'text' ? [e.text] : []));
      assert.ok(!texts.includes('Family code') && !texts.includes(code), texts.join(' | '));
    } finally {
    }
  } finally {
    await familyCodes(true);
  }
});

test('the organizer turns family codes on and off', async () => {
  const welcome = async () => ((await (await fetch(new URL('api/kiosk/welcome', race.baseUrl))).json()) as { signup: string | null }).signup;
  assert.equal(await familyCodes(false), false);
  assert.equal(await welcome(), null);
  assert.equal(await familyCodes(true), true);
  assert.equal(await welcome(), new URL('signup', race.baseUrl).pathname);
  const anonymous = await fetch(new URL('api/actions/signup.codes', race.baseUrl), {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ on: '0' }),
  });
  assert.notEqual(anonymous.status, 200, 'only the organizer');
  assert.equal(await welcome(), new URL('signup', race.baseUrl).pathname, 'still on');
});
