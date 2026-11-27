// Two hosted races on one server, at /<slug-a>/ and /<slug-b>/
// (DERBYNEXT_HOSTED=1 with DERBYNEXT_POSTGRES): signing in, racers and live
// updates stay with their race, and the top of the site reaches no race.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createHostedRace, hosted } from '../src/db/race-db.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

const skip = hosted() ? false : 'needs DERBYNEXT_HOSTED=1 and DERBYNEXT_POSTGRES';

let a: RaceServer;
let baseB = '';
let origin = '';

before(async () => {
  if (skip) return;
  a = await startRaceServer('derbynext-hosted-races-');
  origin = new URL(a.baseUrl).origin;
  const slug = `test-b-${randomBytes(4).toString('hex')}`;
  await createHostedRace(slug, { settings: [['photo-directory', a.dataDir], ['car-photo-directory', a.dataDir]] });
  baseB = `${origin}/${slug}/`;
});

after(async () => { await a?.close(); });

async function action(base: string, cookie: string, name: string, fields: Record<string, string>): Promise<Response> {
  return await fetch(new URL(`api/actions/${name}`, base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
}

async function racerNames(base: string, cookie: string): Promise<string[]> {
  const res = await fetch(new URL('api/queries/racer.list', base), { headers: { cookie } });
  const json = await res.json() as { racers?: { lastname: string }[] };
  return (json.racers ?? []).map((r) => r.lastname);
}

test("a coordinator's sign-in at one race is nothing at another", { skip }, async () => {
  const cookie = await a.coordinator();
  assert.equal((await action(a.baseUrl, cookie, 'racer.add', { firstname: 'Ann', lastname: 'OnlyInA', carno: '101' })).status, 200);
  // The same cookie at race B: an empty session there, so not signed in
  const atB = await action(baseB, cookie, 'racer.add', { firstname: 'Bo', lastname: 'Sneaky', carno: '102' });
  assert.equal(atB.status, 403, await atB.clone().text());
  assert.match(await atB.text(), /notauthorized|permission|sign/i);
  // Signed in at B, B has none of A's racers
  const login = await fetch(new URL('api/actions/role.login', baseB), {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'RaceCoordinator', password: 'doyourbest' }),
  });
  const cookieB = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  assert.match(login.headers.getSetCookie()[0] ?? '', new RegExp(`Path=${new URL(baseB).pathname}`), "B's cookie is for B's address");
  assert.deepEqual(await racerNames(baseB, cookieB), []);
  assert.ok((await racerNames(a.baseUrl, cookie)).includes('OnlyInA'));
});

test("one race's browsers don't hear another race's changes", { skip }, async () => {
  const cookie = await a.coordinator();
  const listen = async (base: string) => {
    const controller = new AbortController();
    const res = await fetch(new URL('_derbynext/changes', base), { signal: controller.signal });
    const reader = res.body!.getReader();
    let text = '';
    const reading = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += new TextDecoder().decode(value);
        }
      } catch { /* aborted */ }
    })();
    return { stop: async () => { controller.abort(); await reading; return text; } };
  };
  const atA = await listen(a.baseUrl);
  const atB = await listen(baseB);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await action(a.baseUrl, cookie, 'racer.add', { firstname: 'Cy', lastname: 'Heard', carno: '103' })).status, 200);
  await new Promise((r) => setTimeout(r, 700));
  const [heardA, heardB] = [await atA.stop(), await atB.stop()];
  assert.match(heardA, /event: change/, 'race A hears its change');
  assert.doesNotMatch(heardB, /event: change/, 'race B hears nothing');
});

test('the top of the site reaches no race', { skip }, async () => {
  assert.equal((await fetch(new URL('/', origin))).status, 200);
  for (const path of ['/api/race/state', '/api/queries/racer.list', '/checkin', '/_derbynext/changes', '/no-such-race/checkin']) {
    assert.equal((await fetch(new URL(path, origin))).status, 404, path);
  }
  assert.equal((await fetch(new URL('/js/jquery.js', origin))).status, 200, 'shared files are served');
  const bare = await fetch(new URL(new URL(baseB).pathname.replace(/\/$/, ''), origin), { redirect: 'manual' });
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), new URL(baseB).pathname);
});
