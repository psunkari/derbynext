// DerbyNext browser TypeScript entry point (bundled to website/assets/derbynext.js).

import { initAwardsPage } from './awards.ts';
import { initCheckinPage } from './checkin.ts';
import { initCoordinatorPage } from './coordinator.ts';
import { initExportPage } from './export.ts';
import { initHistoryPage } from './history.ts';
import { initJudgingPage } from './judging.ts';
import { initKiosksPage } from './kiosks.ts';
import { initOndeckPage } from './ondeck.ts';
import { initPhotosPage } from './photos.ts';
import { initKioskApp } from './kiosk/index.ts';
import { initPrintPage } from './print.ts';
import { initRacerResultsPage } from './racer-results.ts';
import { initSettingsPage } from './settings.ts';
import { initStandingsPage } from './standings.ts';
import type { LiveRaceState } from './types.ts';
import { initVotePage } from './vote.ts';
import { initPlaylistPage } from './playlist.ts';
import { initScenesPage } from './scenes.ts';
import { initAwardsEditorPage } from './awards-editor.ts';
import { initRacingGroupsPage } from './racing-groups.ts';
import { initImportPage } from './imports.ts';
import { initTimerTestPage } from './timer-test.ts';
import { initBrowserTimerPage } from './browser-timer.ts';
import { initCameraPage, initReplayPage } from './replay.ts';
import { initMobileCheckinPage } from './mobile-checkin.ts';
import { initSampleRosterPage } from './sample-roster.ts';
import { initPlanPage } from './plan.ts';
import { initPracticePage } from './practice.ts';
import { initFinishPage } from './finish.ts';
import { initFamilySignupPage, initSignupPage } from './signup.ts';
import { drawPageQrs } from './qr.ts';
import { initThemeSwitch } from './theme.ts';
import { initCoordinatorTools } from './coordinator-tools.ts';
import { initAllSettings } from './settings-all.ts';
import { initSetupPage } from './setup.ts';

function showToast(message: string): void {
  const container = document.getElementById('dn-toasts');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'dn-toast';
  const dot = document.createElement('span');
  dot.className = 'dn-dot ok';
  const text = document.createElement('span');
  text.textContent = message;
  el.append(dot, text);
  container.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

function initSidebarDrawer(): void {
  const btn = document.getElementById('dn-menu-btn');
  const sidebar = document.getElementById('dn-sidebar');
  if (!btn || !sidebar) return;
  btn.addEventListener('click', () => {
    sidebar.classList.toggle('open');
  });
}

function initLoginForm(): void {
  const form = document.getElementById('dn-login-form') as HTMLFormElement | null;
  if (!form) return;
  const roleEl = document.getElementById('dn-login-role') as HTMLSelectElement;
  const passEl = document.getElementById('dn-login-password') as HTMLInputElement;
  const errEl = document.getElementById('dn-login-error') as HTMLElement;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.classList.add('dn-hidden');
    try {
      const res = await fetch('api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: roleEl.value, password: passEl.value }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        errEl.textContent = data.message ?? 'Login failed';
        errEl.classList.remove('dn-hidden');
        return;
      }
      const next = new URLSearchParams(location.search).get('next');
      window.location.href = next?.startsWith('/') && !next.startsWith('//') ? next : './';
    } catch {
      errEl.textContent = 'Network error while signing in.';
      errEl.classList.remove('dn-hidden');
    }
  });
}

function updateHeaderTelemetry(state: LiveRaceState): void {
  const timerPill = document.getElementById('dn-timer-pill');
  if (!timerPill) return;
  const dot = timerPill.querySelector('.dn-dot');
  const label = timerPill.querySelector('span:last-child');
  if (dot) dot.className = `dn-dot ${state.timer.none || state.timer.state === 2 || state.timer.state === 3 ? 'ok' : 'warn'}`;
  const message = state.timer.none ? 'No timer · finish line' : state.timer.message || `Timer (${state.timer.lanes} lanes)`;
  if (label) label.textContent = state.timer.simulated ? `SIMULATED · ${message}` : message;
  timerPill.title = state.timer.simulated ? 'The simulated timer is on (Settings)' : '';
}

function initLiveSse(onState?: (state: LiveRaceState) => void): void {
  const ssePill = document.getElementById('dn-sse-pill');
  const isCoordinator = Boolean(document.getElementById('dn-coordinator-root'));
  const isCheckin = Boolean(document.getElementById('dn-checkin-root'));
  const isOndeck = Boolean(document.getElementById('dn-ondeck-root'));
  const isStandings = Boolean(document.getElementById('dn-standings-root'));
  const isKiosks = Boolean(document.getElementById('dn-kiosks-root'));
  const isAwards = Boolean(document.getElementById('dn-awards-root'));
  const isRacerResults = Boolean(document.getElementById('dn-racer-results-root'));
  const isFinish = Boolean(document.getElementById('dn-finish-root'));
  if (
    !isFinish &&
    !ssePill &&
    !isCoordinator &&
    !isCheckin &&
    !isOndeck &&
    !isStandings &&
    !isKiosks &&
    !isAwards &&
    !isRacerResults
  ) {
    return;
  }

  const setSseStatus = (ok: boolean, text: string) => {
    if (!ssePill) return;
    const dot = ssePill.querySelector('.dn-dot');
    const label = ssePill.querySelector('span:last-child');
    if (dot) dot.className = `dn-dot ${ok ? 'ok' : 'warn'}`;
    if (label) label.textContent = text;
  };

  const applyState = (state: LiveRaceState) => {
    updateHeaderTelemetry(state);
    onState?.(state);
    window.dispatchEvent(new CustomEvent('dn:state', { detail: state }));
  };

  const es = new EventSource('_derbynext/changes');
  es.addEventListener('open', () => setSseStatus(true, 'Live SSE'));
  es.addEventListener('error', () => setSseStatus(false, 'Reconnecting'));
  es.addEventListener('change', (ev) => {
    let name = '';
    try {
      name = (JSON.parse((ev as MessageEvent<string>).data) as { action?: string }).action ?? '';
    } catch {
      // Ignore malformed change frame
    }
    window.dispatchEvent(new CustomEvent('dn:change', { detail: name }));
  });
  es.addEventListener('state', (ev) => {
    try {
      applyState(JSON.parse((ev as MessageEvent<string>).data) as LiveRaceState);
    } catch {
      // Ignore malformed state frame
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  initKioskApp();
  initSidebarDrawer();
  initLoginForm();
  initCheckinPage(showToast);
  const coordinator = initCoordinatorPage(showToast);
  initOndeckPage();
  initStandingsPage();
  initSettingsPage(showToast);
  initKiosksPage(showToast);
  initHistoryPage();
  initAwardsPage(showToast);
  initRacerResultsPage();
  initJudgingPage(showToast);
  initExportPage(showToast);
  initPhotosPage(showToast);
  initPrintPage();
  initVotePage();
  initPlaylistPage();
  initScenesPage();
  initAwardsEditorPage();
  initRacingGroupsPage();
  initImportPage();
  initTimerTestPage();
  initBrowserTimerPage();
  initReplayPage();
  initCameraPage();
  initMobileCheckinPage();
  initSampleRosterPage();
  void initPlanPage();
  void initPracticePage();
  initFinishPage();
  void initSignupPage();
  initFamilySignupPage();
  drawPageQrs();
  initThemeSwitch();
  initCoordinatorTools();
  initAllSettings();
  initSetupPage();
  initLiveSse(coordinator.onState);
  // Expose toast helper for inline interactions
  (window as unknown as { dnToast?: (msg: string) => void }).dnToast = showToast;
});
