// Race Console (Coordinator) client module for DerbyNext.

import { act } from './calls.ts';
import type { LiveRaceState } from './types.ts';
import { action, clear, failed, h, toast } from './ui.ts';

/** TIMER_RUNNING in the server's timer states: started, not finished */
const TIMER_RUNNING = 4;

export function initCoordinatorPage(showToast: (msg: string) => void): { onState: (state: LiveRaceState) => void } {
  const root = document.getElementById('dn-coordinator-root');
  if (!root) {
    return { onState: () => {} };
  }

  const heatTitleEl = document.getElementById('dn-coord-heat-title');
  const racingBtn = document.getElementById('dn-coord-racing-btn') as HTMLButtonElement | null;
  const timerEl = document.getElementById('dn-coord-timer');
  const lanesEl = document.getElementById('dn-coord-lanes');
  const setupHint = document.getElementById('dn-coord-setup-hint');
  const setupText = document.getElementById('dn-coord-setup-text');
  const prevBtn = document.getElementById('dn-coord-prev-btn') as HTMLButtonElement | null;
  const nextBtn = document.getElementById('dn-coord-next-btn') as HTMLButtonElement | null;
  const rerunBtn = document.getElementById('dn-coord-rerun-btn') as HTMLButtonElement | null;
  const startBtn = document.getElementById('dn-coord-start-btn') as HTMLButtonElement | null;
  const manualBtn = document.getElementById('dn-coord-manual-btn') as HTMLButtonElement | null;
  const manualPanel = document.getElementById('dn-coord-manual-panel');
  const manualInputsEl = document.getElementById('dn-coord-manual-inputs');
  const manualCancelBtn = document.getElementById('dn-coord-manual-cancel') as HTMLButtonElement | null;
  const manualSaveBtn = document.getElementById('dn-coord-manual-save') as HTMLButtonElement | null;

  let currentState: LiveRaceState | null = null;

  const postRaceAction = async (url: string, payload: Record<string, unknown>, successMsg?: string): Promise<boolean> => {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        showToast(errData.message ?? 'Race command failed.');
        return false;
      }
      const nextState = (await res.json().catch(() => null)) as LiveRaceState | null;
      if (nextState) {
        renderState(nextState);
      }
      if (successMsg) {
        showToast(successMsg);
      }
      return true;
    } catch {
      showToast('Network error sending race command.');
      return false;
    }
  };

  const renderState = (state: LiveRaceState): void => {
    currentState = state;
    drawWave(state);
    drawCheck(state);
    if (startBtn) {
      // Only with a timer that can release the gate itself
      startBtn.hidden = !state.timer.remoteStart;
      const running = state.timer.state === TIMER_RUNNING;
      startBtn.disabled = !state.nowRacing || state.lanes.length === 0 || running
        || Date.now() - startedAt < 5000;
      startBtn.title = running ? 'The heat is running'
        : !state.nowRacing ? 'Start racing first'
          : state.lanes.length === 0 ? 'No heat to start'
            : 'Release the start gate for this heat';
    }

    if (heatTitleEl) {
      heatTitleEl.textContent =
        state.heat > 0
          ? `${state.className || 'Race'} · Round ${state.round} · Heat ${state.heat} of ${state.numberOfHeats}`
          : 'No Heat Selected';
    }

    if (racingBtn) {
      racingBtn.textContent = state.nowRacing ? 'Pause Racing' : 'Start Racing';
      racingBtn.classList.toggle('dn-btn-primary', !state.nowRacing);
      racingBtn.classList.toggle('dn-btn-danger', state.nowRacing);
    }

    if (timerEl) {
      timerEl.textContent = state.timer.none
        ? `No timer: the finish-line phone enters each heat (${state.timer.lanes} lanes)`
        : state.timer.lanes > 0
        ? `${state.timer.message || 'Ready'} (${state.timer.lanes} lanes)`
        : `${state.timer.message || 'Ready'} (lanes not set)`;
    }
    if (timerEl && state.timer.simulated) {
      const badge = document.createElement('span');
      badge.className = 'dn-sim-badge';
      badge.textContent = 'Simulated';
      badge.title = 'The simulated timer is on (Settings)';
      badge.style.marginLeft = '8px';
      timerEl.appendChild(badge);
    }

    // Before there's anything to race: say what's missing and where to fix it.
    if (setupHint && setupText) {
      const anyScheduled = state.rounds.some((r) => r.heatsScheduled > 0);
      if (state.timer.lanes <= 0) {
        setupText.textContent = 'Set how many lanes your track has (or connect the timer), then generate schedules.';
      } else if (state.rounds.length > 0 && !anyScheduled) {
        setupText.textContent = 'No heats are scheduled yet. Choose Schedule beside a round (under Rounds) to start racing.';
      }
      setupHint.hidden = !(state.timer.lanes <= 0 || (state.rounds.length > 0 && !anyScheduled));
      const settingsLink = setupHint.querySelector<HTMLElement>('a');
      if (settingsLink) settingsLink.hidden = state.timer.lanes > 0;
    }

    if (lanesEl) {
      lanesEl.replaceChildren();
      for (const lane of state.lanes) {
        const card = document.createElement('div');
        card.className = `dn-lane-card dn-lane-${lane.color || lane.lane}`;

        const left = document.createElement('div');
        left.style.display = 'flex';
        left.style.alignItems = 'center';
        left.style.gap = '12px';
        left.style.minWidth = '0';

        const laneBadge = document.createElement('div');
        laneBadge.className = 'dn-mono';
        laneBadge.style.fontWeight = '700';
        laneBadge.style.fontSize = '16px';
        laneBadge.style.minWidth = '32px';
        laneBadge.textContent = `L${lane.lane}`;

        const carBadge = document.createElement('span');
        carBadge.className = 'dn-mono dn-pill';
        carBadge.style.fontWeight = '600';
        carBadge.textContent = `#${lane.carNumber ?? '—'}`;

        const info = document.createElement('div');
        info.style.minWidth = '0';

        const nameEl = document.createElement('div');
        nameEl.style.fontWeight = '600';
        nameEl.textContent = lane.name || 'Empty Lane';

        const carEl = document.createElement('div');
        carEl.style.fontSize = '12px';
        carEl.style.color = 'var(--dn-muted)';
        carEl.textContent = lane.carName;

        info.append(nameEl, carEl);
        left.append(laneBadge, carBadge, info);

        const right = document.createElement('div');
        right.style.display = 'flex';
        right.style.alignItems = 'center';
        right.style.gap = '10px';

        if (!state.usePoints) {
          const timeEl = document.createElement('span');
          timeEl.className = 'dn-mono';
          timeEl.style.fontWeight = '700';
          timeEl.textContent = lane.finishTime !== null && lane.finishTime !== '' ? `${lane.finishTime}s` : '—';
          right.appendChild(timeEl);
        }

        if (lane.finishPlace !== null) {
          const placeEl = document.createElement('span');
          placeEl.className = 'dn-pill dn-mono';
          placeEl.style.fontWeight = '700';
          placeEl.textContent = `#${lane.finishPlace}`;
          right.appendChild(placeEl);
        }

        card.append(left, right);
        lanesEl.appendChild(card);
      }
    }
  };

  // Start Racing runs the race on autopilot: the current heat, then each group in the racing order
  const autopilot = async (anyway: boolean) => {
    try {
      const r = await act('race.autopilot', anyway ? { anyway: true } : {});
      if (r['status'] === 'done') toast('Every group has raced. Time for awards!');
    } catch (err) {
      failed(err);
    }
  };
  racingBtn?.addEventListener('click', () => {
    if (!currentState) return;
    if (currentState.nowRacing) void postRaceAction('api/race/select', { nowRacing: false });
    else void autopilot(false);
  });

  // A heat the bad-result guard held: keep it or rerun it
  const checkEl = document.getElementById('dn-coord-check');
  const drawCheck = (state: LiveRaceState) => {
    if (!checkEl) return;
    const c = state.autopilot?.check;
    checkEl.hidden = !c;
    if (!c) return;
    const answer = (a: 'keep' | 'rerun') => () => void act('race.check', { answer: a })
      .then(() => toast(a === 'rerun' ? `Heat ${c.heat} will run again` : 'Kept; racing on'), failed);
    const odd = c.lanes.map((l) => l.time >= 9.99 ? `car ${l.carnumber} in lane ${l.lane} didn’t finish`
      : `car ${l.carnumber} in lane ${l.lane} took ${l.time.toFixed(3)} s`).join(', ');
    clear(checkEl,
      h('div', null,
        h('div', { style: 'font-weight:700;font-size:16px' }, `Rerun heat ${c.heat}?`),
        h('div', { style: 'font-size:13px;color:var(--dn-muted)' },
          `In ${c.group} heat ${c.heat}, ${odd}. Most cars take ${c.usual.low.toFixed(2)}–${c.usual.high.toFixed(2)} s, `
          + 'so racing stopped in case of a sensor glitch or a car off the track.')),
      h('div.dn-toolbar', null,
        h('button.dn-btn', { type: 'button', onclick: answer('keep') }, 'Keep the result'),
        h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: answer('rerun') }, 'Rerun the heat')));
  };

  // Waiting on a group still checking in
  const waveEl = document.getElementById('dn-coord-wave');
  const drawWave = (state: LiveRaceState) => {
    if (!waveEl) return;
    const w = state.autopilot?.waiting;
    waveEl.hidden = !w;
    if (!w) return;
    const missing = w.total - w.checkedIn;
    const start = h('button.dn-btn.dn-btn-primary', { type: 'button' }, `Start ${w.group}`);
    start.addEventListener('click', () => void autopilot(true));
    clear(waveEl,
      h('div', null,
        h('div', { style: 'font-weight:700;font-size:16px' }, `${w.group} are next: ${w.checkedIn} of ${w.total} checked in`),
        h('div', { style: 'font-size:13px;color:var(--dn-muted)' }, missing === 1
          ? 'One racer hasn’t checked in. Start without them, or wait and check them in first.'
          : `${missing} racers haven’t checked in. Start without them, or wait and check them in first.`)),
      h('div.dn-toolbar', null, h('a.dn-btn', { href: 'checkin' }, 'Check-In'), start));
  };

  prevBtn?.addEventListener('click', () => {
    void postRaceAction('api/race/select', { heat: 'prev' });
  });

  nextBtn?.addEventListener('click', () => {
    void postRaceAction('api/race/select', { heat: 'next' });
  });

  // A second press would start the next heat as soon as it's staged, so the
  // button rests a few seconds after each start
  let startedAt = 0;
  startBtn?.addEventListener('click', () => {
    startedAt = Date.now();
    startBtn.disabled = true;
    void postRaceAction('api/race/start', {}, 'Starting the heat…');
    setTimeout(() => { if (currentState) renderState(currentState); }, 5000);
  });

  rerunBtn?.addEventListener('click', () => {
    void postRaceAction('api/race/rerun', { heat: 'current' }).then((ok) => {
      if (ok) toast('Heat set to run again', 'ok', { run: () => action('heat.reinstate'), done: 'Results put back' });
    });
  });

  manualBtn?.addEventListener('click', () => {
    if (!currentState || !manualPanel || !manualInputsEl) return;
    manualInputsEl.replaceChildren();

    for (const lane of currentState.lanes) {
      const fieldWrap = document.createElement('label');
      fieldWrap.style.display = 'flex';
      fieldWrap.style.flexDirection = 'column';
      fieldWrap.style.gap = '4px';
      fieldWrap.style.fontSize = '13px';

      const labelText = document.createElement('span');
      labelText.textContent = `Lane ${lane.lane}${lane.name ? ` — ${lane.name}` : ''}`;

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'dn-input dn-mono';
      input.setAttribute('data-lane', String(lane.lane));
      if (currentState.usePoints) {
        input.placeholder = 'Place (e.g. 1)';
        input.value = lane.finishPlace !== null ? String(lane.finishPlace) : '';
      } else {
        input.placeholder = 'Time in seconds (e.g. 3.125)';
        input.value = lane.finishTime !== null ? String(lane.finishTime) : '';
      }

      fieldWrap.append(labelText, input);
      manualInputsEl.appendChild(fieldWrap);
    }

    manualPanel.classList.remove('dn-hidden');
  });

  manualCancelBtn?.addEventListener('click', () => {
    manualPanel?.classList.add('dn-hidden');
  });

  manualSaveBtn?.addEventListener('click', () => {
    if (!manualInputsEl || !currentState) return;
    const inputs = Array.from(manualInputsEl.querySelectorAll<HTMLInputElement>('input[data-lane]'));
    const usePoints = currentState.usePoints;
    const lanesPayload = inputs.map((input) => {
      const laneNum = Number(input.getAttribute('data-lane'));
      const val = input.value.trim();
      return usePoints ? { lane: laneNum, place: val } : { lane: laneNum, time: val };
    });

    manualPanel?.classList.add('dn-hidden');
    void postRaceAction('api/race/results', {
      roundid: currentState.roundid,
      heat: currentState.heat,
      overwrite: true,
      lanes: lanesPayload,
    }, 'Manual heat results saved.');
  });

  void fetch('api/race/state')
    .then((r) => (r.ok ? (r.json() as Promise<LiveRaceState>) : null))
    .then((s) => {
      if (s) renderState(s);
    })
    .catch(() => {
      showToast('Failed to load initial race state.');
    });

  return {
    onState: renderState,
  };
}
