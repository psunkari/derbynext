// DerbyNext's additional pages, beyond those in
// modern.ts.

import { currentRace, timeZoneNames } from '../http/race-context.ts';
import { TypedDb } from '../db/typed-db.ts';
import { preferredUrls } from '../http/server-urls.ts';
import type { AppContext } from '../app-context.ts';
import { html } from '../http/html.ts';
import type { Router } from '../http/router.ts';
import { registerCheckinPage } from './modern-checkin.ts';
import { registerSettingsApi } from './modern-settings.ts';
import { registerSetupPage } from './modern-setup.ts';
import { registerPlaylistPage } from './modern-playlist.ts';
import { registerVotePage } from './modern-vote.ts';
import { Permission } from '../session/permissions.ts';
import { registerModernPage, registerPageApi } from './modern-page.ts';
import { practiceState } from '../domain/practice.ts';
import { familyCodesOn, resultsShared, signedUpCount, signupOpen } from '../domain/families.ts';
import { publicPhones } from '../domain/phones.ts';
import { signupToken } from '../routes/signup.ts';
import { CLUBS, DESIGN_AWARDS, estimate, readPlan } from '../domain/plan.ts';
import { plural } from '../text/english.ts';
import { validMobileCheckinToken, validPurposeToken } from '../session/mobile-checkin-token.ts';

export function registerMorePages(router: Router, app: AppContext): void {
  registerVotePage(router, app);
  registerCheckinPage(router, app);
  registerSettingsApi(router, app);
  registerSetupPage(router, app);
  registerPlaylistPage(router, app);
  registerModernPage(router, app, {
    path: '/plan',
    title: 'Plan the Race',
    nav: 'plan',
    phase: 'Before Race',
    intro: 'Answer a few questions and DerbyNext sets up the race. You can change the answers any time before racing.',
    permission: Permission.SetUp,
    root: 'dn-plan-root',
  });
  registerPageApi(router, app, '/api/plan', Permission.SetUp, async ({ db, settings, session }) => {
    const plan = await readPlan(db, settings);
    const race = currentRace();
    // Hosted: no timer plugged into the server; the race's time zone is asked here too
    if (race && plan.timer === 'this-computer') plan.timer = 'browser';
    return {
      plan,
      clubs: CLUBS,
      designAwards: DESIGN_AWARDS,
      estimate: await estimate(db, settings),
      ...(race ? {
        hosted: {
          timeZone: session.timezone,
          timeZones: timeZoneNames(),
          raceDate: (await import('../db/race-db.ts').then((m) => m.raceRetentionInfo(race.id!)))?.raceDate ?? '',
        },
      } : {}),
    };
  });
  registerModernPage(router, app, {
    path: '/practice',
    title: 'Practice Derby',
    nav: 'home',
    phase: 'Before Race',
    intro: 'A full rehearsal with pretend racers and a pretend timer. When you end practice, the race goes back exactly as it was.',
    permission: Permission.SetUp,
    root: 'dn-practice-root',
  });
  registerPageApi(router, app, '/api/practice', Permission.SetUp, async ({ db, settings }) => ({
    state: practiceState(settings),
    racers: Number(await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo') ?? 0),
    raceStarted: Number(await db.value<number>('SELECT COUNT(*) FROM RaceChart WHERE COALESCE(finishtime, finishplace) IS NOT NULL') ?? 0) > 0,
    groups: (await readPlan(db, settings)).groups.slice(0, 3),
  }));
  registerModernPage(router, app, {
    path: '/awards-editor',
    title: 'Awards',
    heading: 'Set Up Awards',
    nav: 'awards-editor',
    phase: 'Before Race',
    intro: 'The awards your race gives besides speed: add them, choose who can win each, and set their order.',
    permission: Permission.EditAwards,
    signInAs: 'the Race Coordinator to edit awards',
    root: 'dn-awards-editor-root',
    props: (ctx) => ({ supergroup: ctx.settings.labels().supergroup.singular, subgroups: ctx.settings.boolean('use-subgroups') }),
  });
  registerModernPage(router, app, {
    path: '/racing-groups',
    title: 'Groups',
    nav: 'racing-groups',
    phase: 'Before Race',
    intro: 'Choose how racers are grouped for racing and awards, and set up the groups.',
    permission: Permission.SetUp,
    root: 'dn-racing-groups-root',
    props: (ctx) => ({
      nPack: ctx.settings.string('n-pack-trophies', '3'),
      nDen: ctx.settings.string('n-den-trophies', '3'),
      nRank: ctx.settings.string('n-rank-trophies', '0'),
    }),
  });
  registerModernPage(router, app, {
    path: '/import',
    title: 'Import',
    nav: 'setup',
    phase: 'Before Race',
    intro: 'Bring a roster, awards or results in from a spreadsheet, or restore a race from a snapshot.',
    permission: Permission.SetUp,
    root: 'dn-import-root',
    actions: () => html`<a class="dn-btn" href="setup">Race Files</a>`,
    props: async (ctx) => {
      const labels = ctx.settings.labels();
      const count = async (sql: string) => {
        try {
          return Number(await ctx.db.value<number>(sql) ?? 0);
        } catch {
          return 0;
        }
      };
      let partitions: string[] = [];
      try {
        partitions = (await ctx.db.all<{ name: string }>('SELECT name FROM Partitions ORDER BY sortorder, name')).map((p) => p.name);
      } catch { /* no partitions table yet */ }
      return {
        partitionLabel: labels.partition.singular, supergroupLabel: labels.supergroup.singular,
        groupLabel: labels.group.singular, subgroupLabel: labels.subgroup.singular, partitions,
        racers: await count('SELECT COUNT(*) AS n FROM RegistrationInfo'), awards: await count('SELECT COUNT(*) AS n FROM Awards'),
      };
    },
  });
  registerModernPage(router, app, {
    path: '/timer-test',
    title: 'Timer Test',
    nav: 'timer-test',
    phase: 'Before Race',
    intro: 'Check the timer before the race: run test heats, mark empty lanes, and see what the timer reports.',
    permission: Permission.ControlRace,
    root: 'dn-timer-test-root',
    actions: () => html`<a class="dn-btn" href="coordinator">Race Console</a>`,
    props: (ctx) => ({
      lanes: ctx.settings.laneCount(), reverse: ctx.settings.boolean('reverse-lanes'),
      sendLogs: ctx.settings.boolean('timer-send-logs'),
    }),
  });
  registerModernPage(router, app, {
    path: '/timer',
    title: 'Browser Timer',
    nav: 'timer',
    phase: 'During Race',
    intro: 'Run the track timer from this computer over its USB cable, in Chrome or Edge, with nothing to install. Use it when DerbyNext runs somewhere else.',
    // A Timer (a paired timer laptop, hosted) runs it too: it only sends what the timer reports
    permission: Permission.SetUp | Permission.TimerMessage,
    root: 'dn-timer-root',
    actions: () => html`<a class="dn-btn" href="timer-test">Timer Test</a>`,
  });
  registerModernPage(router, app, {
    path: '/replay',
    title: 'Instant Replay',
    root: 'dn-replay-root',
    permission: Permission.ControlRace | Permission.TimerMessage,
    signInAs: 'the Race Coordinator to run the replay camera on this computer',
    bare: true,
    dark: true,
    props: (ctx) => {
      const address = ctx.url.searchParams.get('address');
      return {
        kioskUrl: `/kiosk${address ? `?${new URLSearchParams({ address })}` : ''}`,
        websocketUrl: ctx.settings.string('_websocket_url', ''),
        uploadVideos: ctx.settings.boolean('upload-videos'),
      };
    },
    scripts: ['/js/jquery.js', '/js/adapter.js', '/js/message-poller.js', '/js/viewer-signaling.js', '/js/video-capture.js',
      '/js/circular-frame-buffer.js'],
  });
  registerModernPage(router, app, {
    path: '/camera',
    title: 'Replay Camera',
    heading: 'Replay Camera',
    root: 'dn-camera-root',
    bare: true,
    props: (ctx) => ({ websocketUrl: ctx.settings.string('_websocket_url', '') }),
    scripts: ['/js/jquery.js', '/js/adapter.js', '/js/message-poller.js', '/js/camera-signaling.js'],
  });
  const mobileCheckin = Permission.CheckInRacers | Permission.RevertCheckIn | Permission.PhotoUpload;
  registerModernPage(router, app, {
    path: '/mcheckin',
    title: 'Mobile Check-In',
    root: 'dn-mcheckin-root',
    bare: true,
    permission: mobileCheckin,
    signInAs: 'race crew, or scan the QR code on the Check-In page, to check racers in from this phone',
    // The Check-In page's QR code carries a token good for an hour
    grant: async (url, settings) => {
      const tok = url.searchParams.get('tok');
      return tok !== null && await validMobileCheckinToken(settings, tok) ? mobileCheckin : 0;
    },
    scripts: ['/js/zxing.js', '/js/facedetection.js'],
  });
  // Family sign-up: parents add their own racers from the organizer's link
  registerModernPage(router, app, {
    path: '/signup',
    title: 'Sign Up',
    root: 'dn-signup-root',
    bare: true,
    props: (ctx) => ({
      tok: ctx.url.searchParams.get('tok') ?? '', family: ctx.url.searchParams.get('family') ?? '',
      code: ctx.url.searchParams.get('code') ?? '',
      codes: familyCodesOn(ctx.settings),
    }),
  });
  registerModernPage(router, app, {
    path: '/family-signup',
    title: 'Families',
    nav: 'checkin',
    phase: 'Before Race',
    intro: 'Families sign up their own racers from their phones, follow them on race day, and keep their results. Each family sees only its own racers.',
    permission: Permission.SetUp,
    root: 'dn-family-signup-root',
    props: async (ctx) => ({
      open: signupOpen(ctx.settings),
      url: `${preferredUrls(ctx.req, ctx.site.configDir, ctx.url.protocol === 'https:')[0] ?? ''}/signup?tok=${await signupToken(ctx.settings)}`,
      signedUp: await signedUpCount(ctx.db),
      shared: resultsShared(ctx.settings),
      codes: familyCodesOn(ctx.settings),
      phones: publicPhones(ctx.settings),
      hosted: Boolean(currentRace()),
    }),
  });
  // The finish line, for a race with no timer: a phone taps the finishing order.
  registerModernPage(router, app, {
    path: '/finish',
    title: 'Finish Line',
    root: 'dn-finish-root',
    bare: true,
    permission: Permission.ControlRace | Permission.TimerMessage,
    signInAs: 'the Race Coordinator, or scan the finish-line QR code on the Race Console',
    // The Race Console's QR code carries a finish-line token good for the day
    grant: async (url, settings) => {
      const tok = url.searchParams.get('tok');
      return tok !== null && await validPurposeToken(settings, 'finish', tok) ? Permission.TimerMessage : 0;
    },
  });
  registerModernPage(router, app, {
    path: '/sample-roster',
    title: 'Sample Roster',
    heading: 'Make a Sample Roster',
    nav: 'setup',
    phase: 'Before Race',
    intro: 'Make up pretend racers, with pictures, in a typical race-by-den layout: handy for practice and demonstrations.',
    permission: Permission.CheckInRacers,
    root: 'dn-sample-roster-root',
    props: async (ctx) => ({
      groups: plural(ctx.settings.labels().group.singular),
      racers: Number(await ctx.db.value<number>('SELECT COUNT(*) AS n FROM RegistrationInfo') ?? 0),
    }),
  });
  registerModernPage(router, app, {
    path: '/scenes',
    title: 'Scenes',
    nav: 'kiosk-dashboard',
    phase: 'During Race',
    intro: 'A scene sets what each named screen shows. Apply one on the Screens to switch every screen at once.',
    permission: Permission.SetUp,
    root: 'dn-scenes-root',
    actions: () => html`<a class="dn-btn" href="kiosk-dashboard">Screens</a>`,
  });
}
