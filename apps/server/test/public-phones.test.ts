// "Phones at the race" (domain/phones.ts): with only the race's own devices
// (the default), nothing for families or the audience on phones works or
// shows; with everyone's phones, it does. Volunteers' features work either way.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startRaceServer } from './race-server.ts';
import type { RaceServer } from './race-server.ts';

let race: RaceServer;
let cookie = '';

before(async () => {
  race = await startRaceServer('derbynext-phones-');
  await race.exec(`INSERT INTO Classes (classid, class, sortorder) VALUES (1, 'Lions', 1) ON CONFLICT DO NOTHING;
    INSERT INTO Ranks (rankid, rank, classid, sortorder) VALUES (1, 'Lions', 1, 1) ON CONFLICT DO NOTHING;
    INSERT INTO Partitions (partitionid, name, rankid, sortorder) VALUES (1, 'Lions', 1, 1) ON CONFLICT DO NOTHING;
    INSERT INTO RegistrationInfo (racerid, carnumber, lastname, firstname, classid, rankid, partitionid, passedinspection)
      VALUES (1, 101, 'Brontë', 'Zoë', 1, 1, 1, 1)`);
  cookie = await race.coordinator();
});

after(async () => {
  await race?.close();
});

async function call(name: string, fields: Record<string, string>, who = cookie): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(new URL(`api/actions/${name}`, race.baseUrl), {
    method: 'POST', headers: { ...(who ? { cookie: who } : {}), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

const get = async (path: string) => {
  const res = await fetch(new URL(path, race.baseUrl));
  return { status: res.status, text: await res.text() };
};

test('a new race uses only its own devices: nothing for families or the audience', async () => {
  const welcome = JSON.parse((await get('api/kiosk/welcome')).text) as { signup: string | null; phones: boolean };
  assert.deepEqual([welcome.signup, welcome.phones], [null, false], 'no QR code on the Welcome screen');

  for (const path of ['api/signup', 'api/signup?code=AAAAAA', 'api/signup/certificate?racer=1']) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.equal((JSON.parse(res.text) as { error: string }).error, 'no-phones', path);
  }
  for (const [name, fields] of [['signup.open', { open: '1' }], ['signup.share', { share: '1' }], ['signup.codes', { on: '1' }],
    ['family.link', { racer: '1' }], ['ballot.open', { state: 'open' }]] as const) {
    const { status, body } = await call(name, fields);
    assert.notEqual(status, 200, name);
    assert.equal(body['code'] ?? body['error'], 'no-phones', `${name}: ${JSON.stringify(body)}`);
  }
  // The ballot page shows no cars, and no vote counts
  const ballot = await get('vote');
  assert.equal(ballot.status, 200);
  assert.ok(ballot.text.includes('&quot;phones&quot;:false') || ballot.text.includes('"phones":false'), 'the Vote page knows');
  assert.ok(!ballot.text.includes('Brontë') && !ballot.text.includes('101'), 'no cars on it');
  const vote = await call('vote.cast', { awardid: '1', votes: '[1]' }, '');
  assert.notEqual(vote.status, 200);
});

test('volunteers still work without public phones', async () => {
  const checkin = await fetch(new URL('checkin', race.baseUrl), { headers: { cookie } });
  assert.equal(checkin.status, 200);
  const close = await call('ballot.open', { state: 'closed' });
  assert.equal(close.status, 200, 'closing voting is always fine');
});

test('the family secret is not readable without signing in', async () => {
  await call('phones.set', { everyone: '1' });
  await call('signup.codes', { on: '1' });
  // Printing a card makes the secret
  await fetch(new URL('render-document/racer/CheckInCardDocument?ids=1', race.baseUrl), { headers: { cookie } });
  const res = await fetch(new URL('api/queries/settings.list?key=derbynext-family-secret', race.baseUrl));
  const body = await res.json() as { settings?: Record<string, string | null> };
  assert.equal(body.settings?.['derbynext-family-secret'], undefined);
  const all = await (await fetch(new URL('api/queries/settings.list', race.baseUrl))).json() as { settings?: Record<string, unknown> };
  assert.ok(!Object.keys(all.settings ?? {}).some((k) => k.includes('secret')));
});

test("with everyone's phones, families' features come back, as the organizer chooses", async () => {
  // Plan the Race asks it too
  const planned = await call('plan.save', { club: 'cub-scouts', lanes: '4', groups: 'Lions', phones: 'everyone' });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.equal((await call('signup.open', { open: '1' })).status, 200);
  const welcome = JSON.parse((await get('api/kiosk/welcome')).text) as { signup: string | null; phones: boolean };
  assert.equal(welcome.phones, true);
  assert.ok((welcome.signup ?? '').startsWith(`${new URL('signup', race.baseUrl).pathname}?tok=`), welcome.signup ?? '');
  assert.equal((await call('family.link', { racer: '1' })).status, 200);
  assert.equal((await call('ballot.open', { state: 'open' })).status, 200);
  const ballot = await get('vote');
  assert.ok(ballot.text.includes('Brontë') || ballot.text.includes('101'), 'cars on the ballot');

  // And back: Plan the Race says only our own devices
  assert.equal((await call('plan.save', { club: 'cub-scouts', lanes: '4', groups: 'Lions', phones: 'ours' })).status, 200);
  const after = JSON.parse((await get('api/kiosk/welcome')).text) as { signup: string | null; phones: boolean };
  assert.deepEqual([after.signup, after.phones], [null, false], 'sign-up was open, but phones are off');
  assert.equal((await call('vote.cast', { awardid: '1', votes: '[1]' }, '')).status !== 200, true);
});
