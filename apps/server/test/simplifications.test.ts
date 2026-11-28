// Regression tests for Derby Management Simplifications (1–7 + Copy Setup):
// 1. Collapsed sidebar (~10 hubs + More views & tools disclosure) for Staff vs Guests, Desktop vs Hosted
// 2. Screens (/kiosk-dashboard) inline #dn-scenes-root and mode-aware pairing UI
// 3. Unified Timer hub (/timer-test) hosting Track Timer on This Computer + Simulated Timer
// 4. Unified Awards 3-tab hub (/awards, /awards?tab=setup|judge|present, /awards-editor, /judging, RaceCrew -> Judge)
// 5 & 6. Clean /settings (no duplicate Round Schedules or Timer cards) and /racing-groups -> Plan back link
// 7. POST /api/race/copy-setup (.zip archive setup copy), Check-In toolbar actions, and Desktop /access + password updates

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRace } from '../src/http/race-context.ts';
import type { PageContext } from '../src/pages/pages.ts';
import { visibleMoreNavItems, visibleNavGroups } from '../src/ui/shell.ts';
import { startRaceServer } from './race-server.ts';

test('Sidebar collapses to ~11 primary links for Coordinators on Desktop and Hosted, with More disclosure and clean Guest view', () => {
  const makeCtx = (permissions: number): PageContext => ({
    session: { role: permissions ? 'RaceCoordinator' : '', permissions, anonymousPermissions: permissions ? 0 : 1 },
  } as unknown as PageContext);

  // Desktop Coordinator: 11 primary links across Prepare, Race & Awards, Manage
  const desktopGroups = visibleNavGroups(makeCtx(-1));
  assert.deepEqual(desktopGroups.map((g) => g.phase), ['Prepare', 'Race & Awards', 'Manage']);
  const desktopIds = desktopGroups.flatMap((g) => g.items.map((i) => i.id));
  assert.deepEqual(desktopIds, [
    'home', 'plan', 'checkin', 'photos', 'timer-test',
    'coordinator', 'kiosk-dashboard', 'awards', 'standings',
    'access', 'setup', 'settings',
  ]);
  const desktopMore = visibleMoreNavItems(makeCtx(-1)).map((i) => i.id);
  assert.ok(desktopMore.includes('print'));
  assert.ok(desktopMore.includes('export'));
  assert.ok(desktopMore.includes('history'));

  // Hosted Coordinator: 'people' replaces 'access', 'Backups' label on setup
  withRace({ slug: 'pack153', id: 1, status: 'approved', maxRacers: 200, maxMediaMb: 2048 }, () => {
    const hostedGroups = visibleNavGroups(makeCtx(-1));
    const hostedIds = hostedGroups.flatMap((g) => g.items.map((i) => i.id));
    assert.ok(hostedIds.includes('people'));
    assert.ok(!hostedIds.includes('access'));
    const setupItem = hostedGroups.flatMap((g) => g.items).find((i) => i.id === 'setup');
    assert.equal(setupItem?.label, 'Backups');
  });

  // Guest: sees Race group with spectator pages and empty More list
  const guestGroups = visibleNavGroups(makeCtx(0));
  assert.equal(guestGroups.length, 1);
  assert.equal(guestGroups[0]!.phase, 'Race');
  assert.equal(visibleMoreNavItems(makeCtx(0)).length, 0);
});

test('Unified hubs, Copy Setup from .zip archive, and Desktop Team & Access password update work end-to-end', async () => {
  const srcSrv = await startRaceServer('dn-simp-src-');
  const dstSrv = await startRaceServer('dn-simp-dst-');
  try {
    const srcCoord = await srcSrv.coordinator();
    const dstCoord = await dstSrv.coordinator();

    // 1. Configure groups, lanes, awards, and a racer on srcSrv, then export .zip
    await fetch(new URL('api/settings', srcSrv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: srcCoord },
      body: JSON.stringify({ laneCount: 6 }),
    });
    const rRes = await fetch(new URL('api/racers', srcSrv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: srcCoord },
      body: JSON.stringify({ firstname: 'Old', lastname: 'Winner', carname: 'Comet', partition: 'Webelos' }),
    });
    const { racerid } = (await rRes.json()) as { racerid: number };
    await fetch(new URL('api/actions/award.edit', srcSrv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: srcCoord },
      body: new URLSearchParams({ awardid: 'new', name: 'Best Paint Job', awardtypeid: '1' }),
    });
    await fetch(new URL('api/actions/award.winner', srcSrv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: srcCoord },
      body: new URLSearchParams({ awardid: '1', racerid: String(racerid) }),
    });

    const zipRes = await fetch(new URL('api/race/download', srcSrv.baseUrl), { headers: { cookie: srcCoord } });
    assert.equal(zipRes.status, 200);
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());

    // Legacy /preferences endpoint is removed
    const prefRes = await fetch(new URL('preferences', srcSrv.baseUrl), { headers: { cookie: srcCoord } });
    assert.equal(prefRes.status, 404);

    // 2. Copy setup from .zip into empty dstSrv -> copies lanes, Webelos group, and Best Paint Job (winner cleared, 0 racers!)
    const fd = new FormData();
    fd.set('file', new Blob([zipBytes], { type: 'application/zip' }), 'pack-last-year.zip');
    const copyRes = await fetch(new URL('api/race/copy-setup', dstSrv.baseUrl), {
      method: 'POST',
      headers: { cookie: dstCoord },
      body: fd,
    });
    assert.equal(copyRes.status, 200);
    const copyJson = (await copyRes.json()) as { ok: boolean; groups: number; awards: number };
    assert.equal(copyJson.ok, true);
    assert.equal(copyJson.groups, 1);
    assert.equal(copyJson.awards, 1);

    const dstState = (await (await fetch(new URL('api/race/state', dstSrv.baseUrl))).json()) as { lanes: unknown[]; rounds: { className: string; rosterSize: number }[] };
    assert.equal(dstState.rounds[0]?.className, 'Webelos');
    assert.equal(dstState.rounds[0]?.rosterSize, 0, 'racers were not copied');
    const dstSettings = (await (await fetch(new URL('api/settings', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).json()) as { laneCount: number };
    assert.equal(dstSettings.laneCount, 6);

    // 3. Verify unified Timer hub (/timer-test) contains local USB & simulated timer forms, and /settings does not
    const timerHtml = await (await fetch(new URL('timer-test', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.match(timerHtml, /id="dn-local-timer-form"/);
    assert.match(timerHtml, /id="dn-sim-form"/);
    const settingsHtml = await (await fetch(new URL('settings', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.doesNotMatch(settingsHtml, /id="dn-settings-rounds"/);
    assert.doesNotMatch(settingsHtml, /id="dn-local-timer-form"/);

    // 4. Verify Screens (/kiosk-dashboard) embeds inline #dn-scenes-root
    const screensHtml = await (await fetch(new URL('kiosk-dashboard', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.match(screensHtml, /id="dn-scenes-root"/);
    assert.match(screensHtml, /id="dn-edit-scenes-btn"/);

    // 5. Verify unified Awards 3-tab hub (/awards?tab=setup|judge|present, /awards-editor, /judging, and RaceCrew default tab)
    const setupTabHtml = await (await fetch(new URL('awards?tab=setup', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.match(setupTabHtml, /id="dn-awards-editor-root"/);
    const judgeTabHtml = await (await fetch(new URL('awards?tab=judge', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.match(judgeTabHtml, /id="dn-judging-root"/);
    const presentTabHtml = await (await fetch(new URL('awards', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.match(presentTabHtml, /id="dn-awards-root"/);

    // Log in as RaceCrew (default password 'murphy') -> /awards lands on Judge & Ballot instead of 403!
    const crewLogin = await fetch(new URL('api/auth/login', dstSrv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'RaceCrew', password: 'murphy' }),
    });
    assert.equal(crewLogin.status, 200);
    const crewCookie = crewLogin.headers.getSetCookie()[0]!.split(';')[0]!;
    const crewAwards = await fetch(new URL('awards', dstSrv.baseUrl), { headers: { cookie: crewCookie } });
    assert.equal(crewAwards.status, 200);
    assert.match(await crewAwards.text(), /id="dn-judging-root"/);

    // 6. Verify Check-In toolbar links & Desktop /access QR cards + password update
    const checkinHtml = await (await fetch(new URL('checkin', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.match(checkinHtml, /href="family-signup"/);
    assert.match(checkinHtml, /href="print"/);

    const accessHtml = await (await fetch(new URL('access', dstSrv.baseUrl), { headers: { cookie: dstCoord } })).text();
    assert.match(accessHtml, /Mobile Check-In/);
    assert.match(accessHtml, /Local Role Passwords/);

    const pwUpdate = await fetch(new URL('access/passwords', dstSrv.baseUrl), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: dstCoord },
      body: new URLSearchParams({ role: 'RaceCrew', password: 'pinewood2027' }),
    });
    assert.equal(pwUpdate.status, 303);
    assert.match(pwUpdate.headers.get('location') ?? '', /msg=saved/);

    // Old crew password fails; new crew password succeeds!
    const oldCrew = await fetch(new URL('api/auth/login', dstSrv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'RaceCrew', password: 'murphy' }),
    });
    assert.equal(oldCrew.status, 401);
    const newCrew = await fetch(new URL('api/auth/login', dstSrv.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'RaceCrew', password: 'pinewood2027' }),
    });
    assert.equal(newCrew.status, 200);
  } finally {
    await srcSrv.close();
    await dstSrv.close();
  }
});
