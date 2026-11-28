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
import { listCopyableRaces, registerSetupPage } from './modern-setup.ts';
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
    phase: 'Prepare',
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
      totalRacers: Number(await db.value<number>('SELECT COUNT(*) FROM RegistrationInfo') ?? 0),
      copyableRaces: await listCopyableRaces(session),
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
    path: '/racing-groups',
    title: 'Advanced Groups & Finals',
    nav: 'plan',
    phase: 'Prepare',
    intro: 'Configure subgroups, Grand Finals aggregate groups, custom group formation rules, and custom terminology.',
    permission: Permission.SetUp,
    root: 'dn-racing-groups-root',
    actions: () => html`<a class="dn-btn" href="plan">Plan the Race</a>`,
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
    actions: () => html`<a class="dn-btn" href="checkin">Check-In</a><a class="dn-btn" href="setup">${currentRace() ? 'Backups' : 'Race Files'}</a>`,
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
    title: 'Timer',
    nav: 'timer-test',
    phase: 'Prepare',
    intro: 'Connect the track timer (USB on this computer or Browser Timer on a trackside laptop), rehearse with Simulated Timer, and run test heats.',
    permission: Permission.ControlRace,
    root: 'dn-timer-test-root',
    actions: () => html`<a class="dn-btn" href="timer">Open Browser Timer</a><a class="dn-btn dn-btn-primary" href="coordinator">Race Console</a>`,
    beforeRoot: (ctx) => {
      const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
      if ((perms & Permission.SetUp) === 0) return html``;
      const isHosted = currentRace() !== undefined;
      return html`<div class="dn-coord-grid">
        ${isHosted ? html`<div class="dn-card" style="display:flex;flex-direction:column;gap:10px;justify-content:space-between;">
          <div>
            <h2 style="margin:0;font-size:16px;">Trackside USB Timer</h2>
            <div style="font-size:13px;color:var(--dn-muted);margin-top:4px;">
              Plug your track timer into a laptop at the track via USB and open <strong>Browser Timer</strong> in Chrome or Edge — nothing to install.
            </div>
          </div>
          <div class="dn-toolbar">
            <a class="dn-btn dn-btn-primary" href="timer">Open Browser Timer</a>
            <a class="dn-btn" href="devices">Pair Dedicated Timer Laptop</a>
          </div>
        </div>` : html`<form id="dn-local-timer-form" class="dn-card" style="display:flex;flex-direction:column;gap:12px;">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 style="margin:0;font-size:16px;">Track Timer on This Computer</h2>
              <div style="font-size:12px;color:var(--dn-muted);max-width:520px;margin-top:4px;">
                Plug the track timer into this computer (USB or USB-to-serial) and switch this on. If the track is connected to a different laptop, open <a href="timer" style="color:var(--dn-link)">Browser Timer</a> there instead.
              </div>
            </div>
            <label class="dn-switch">
              <input id="dn-local-timer-enabled" type="checkbox" />
              <span id="dn-local-timer-enabled-label">Off</span>
            </label>
          </div>
          <div id="dn-local-timer-status" class="dn-callout" hidden></div>
          <div class="dn-sim-grid">
            <label class="dn-kiosk-field"><span>Port</span>
              <select id="dn-local-timer-port" class="dn-select"></select>
            </label>
            <label class="dn-kiosk-field"><span>Timer model</span>
              <select id="dn-local-timer-model" class="dn-select"></select>
            </label>
          </div>
        </form>`}
        <form id="dn-sim-form" class="dn-card" style="display:flex;flex-direction:column;gap:12px;">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 style="margin:0;font-size:16px;">Simulated Timer</h2>
              <div style="font-size:12px;color:var(--dn-muted);max-width:520px;margin-top:4px;">
                Rehearse or demo a race without hardware — DerbyNext generates realistic heat times automatically and turns this off if a real timer connects.
              </div>
            </div>
            <label class="dn-switch">
              <input id="dn-sim-enabled" type="checkbox" />
              <span id="dn-sim-enabled-label">Off</span>
            </label>
          </div>
          <div id="dn-sim-notice" class="dn-callout" hidden></div>
          <details id="dn-sim-details">
            <summary style="cursor:pointer;font-size:13px;color:var(--dn-muted);">Simulation pace &amp; DNF options</summary>
            <div class="dn-sim-grid" style="margin-top:10px;">
              <label class="dn-kiosk-field"><span>Start each heat</span>
                <select id="dn-sim-start" class="dn-select">
                  <option value="auto">By itself, after a pause</option>
                  <option value="remote">With the Race Console's Start Heat button</option>
                </select>
              </label>
              <label class="dn-kiosk-field"><span>Pause before each heat (seconds)</span>
                <input id="dn-sim-delay" type="number" min="0" max="60" step="1" class="dn-input" />
              </label>
              <label class="dn-kiosk-field"><span>Fastest time (seconds)</span>
                <input id="dn-sim-min" type="number" min="1" max="9" step="0.1" class="dn-input" />
              </label>
              <label class="dn-kiosk-field"><span>Slowest time (seconds)</span>
                <input id="dn-sim-max" type="number" min="1" max="9.9" step="0.1" class="dn-input" />
              </label>
              <label class="dn-kiosk-field"><span>Cars that don't finish (%)</span>
                <input id="dn-sim-dnf" type="number" min="0" max="100" step="1" class="dn-input" />
              </label>
              <label class="dn-kiosk-field"><span>Heats with a tie for first (%)</span>
                <input id="dn-sim-tie" type="number" min="0" max="100" step="1" class="dn-input" />
              </label>
            </div>
          </details>
        </form>
      </div>`;
    },
    props: (ctx) => ({
      lanes: ctx.settings.laneCount(), reverse: ctx.settings.boolean('reverse-lanes'),
      sendLogs: ctx.settings.boolean('timer-send-logs'),
    }),
  });
  registerModernPage(router, app, {
    path: '/timer',
    title: 'Browser Timer',
    nav: 'timer-test',
    phase: 'Prepare',
    intro: 'Run the track timer from this computer over its USB cable, in Chrome or Edge, with nothing to install. Use it when DerbyNext runs somewhere else.',
    // A Timer (a paired timer laptop, hosted) runs it too: it only sends what the timer reports
    permission: Permission.SetUp | Permission.TimerMessage,
    root: 'dn-timer-root',
    actions: () => html`<a class="dn-btn" href="timer-test">Timer</a>`,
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
