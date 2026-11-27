// Settings & Schedule page client module for DerbyNext.

import type { LiveRoundSummary, SettingsResponse } from './types.ts';

export function initSettingsPage(showToast: (msg: string) => void): void {
  const root = document.getElementById('dn-settings-root');
  if (!root) return;

  const form = document.getElementById('dn-settings-form') as HTMLFormElement | null;
  const lanesInput = document.getElementById('dn-set-lanes') as HTMLInputElement | null;
  const trackLengthInput = document.getElementById('dn-set-track-length') as HTMLInputElement | null;
  const nameStyleSelect = document.getElementById('dn-set-name-style') as HTMLSelectElement | null;
  const usePointsInput = document.getElementById('dn-set-use-points') as HTMLInputElement | null;
  const dropSlowestInput = document.getElementById('dn-set-drop-slowest') as HTMLInputElement | null;
  const masterSchedInput = document.getElementById('dn-set-master-sched') as HTMLInputElement | null;
  const roundsEl = document.getElementById('dn-settings-rounds');
  const lanesNeeded = document.getElementById('dn-settings-lanes-needed');
  const lanesQuick = document.getElementById('dn-settings-lanes-quick') as HTMLInputElement | null;
  const lanesSave = document.getElementById('dn-settings-lanes-save') as HTMLButtonElement | null;
  let laneCount = 0;

  const populateForm = (data: SettingsResponse): void => {
    laneCount = data.laneCount;
    if (lanesInput) lanesInput.value = data.laneCount > 0 ? String(data.laneCount) : '';
    if (lanesNeeded) lanesNeeded.hidden = data.laneCount > 0;
    if (trackLengthInput) trackLengthInput.value = String(data.trackLength);
    if (nameStyleSelect) nameStyleSelect.value = String(data.nameStyle);
    if (usePointsInput) usePointsInput.checked = data.usePoints;
    if (dropSlowestInput) dropSlowestInput.checked = data.dropSlowest;
    if (masterSchedInput) masterSchedInput.checked = data.useMasterSched;
  };

  const handleScheduleAction = async (
    url: string,
    roundid: number,
    successMsg: string,
    button: HTMLButtonElement,
  ): Promise<void> => {
    button.disabled = true;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roundid }),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        showToast(errData.message ?? 'Schedule action failed.');
        return;
      }
      await loadSettings();
      showToast(successMsg);
    } catch {
      showToast('Network error updating schedule.');
    } finally {
      button.disabled = false;
    }
  };

  const renderRounds = (rounds: LiveRoundSummary[]): void => {
    if (!roundsEl) return;
    roundsEl.replaceChildren();

    if (rounds.length === 0) {
      const empty = document.createElement('div');
      empty.style.color = 'var(--dn-muted)';
      empty.style.fontSize = '13px';
      empty.textContent = 'No rounds configured.';
      roundsEl.appendChild(empty);
      return;
    }

    for (const r of rounds) {
      const row = document.createElement('div');
      row.style.display = 'flex';
      row.style.alignItems = 'center';
      row.style.justifyContent = 'space-between';
      row.style.gap = '12px';
      row.style.padding = '10px 12px';
      row.style.borderRadius = '8px';
      row.style.background = 'var(--dn-bg)';
      row.style.border = '1px solid var(--dn-border)';

      const info = document.createElement('div');
      info.style.minWidth = '0';

      const title = document.createElement('div');
      title.style.fontWeight = '600';
      title.style.fontSize = '14px';
      title.textContent = r.roundName || r.className || `Round ${r.round}`;

      const meta = document.createElement('div');
      meta.className = 'dn-mono';
      meta.style.fontSize = '12px';
      meta.style.color = 'var(--dn-muted)';
      meta.textContent = `${r.passedCount}/${r.rosterSize} passed · ${r.heatsScheduled} heats`;

      info.append(title, meta);
      row.appendChild(info);

      if (r.heatsScheduled === 0) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dn-btn dn-btn-primary';
        btn.textContent = 'Generate Schedule';
        if (laneCount <= 0) {
          btn.disabled = true;
          btn.title = 'Set the number of lanes first';
        }
        btn.addEventListener('click', () => {
          void handleScheduleAction('api/schedule/generate', r.roundid, 'Schedule generated', btn);
        });
        row.appendChild(btn);
      } else if (r.heatsScheduled > 0 && r.heatsRun === 0) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dn-btn';
        btn.textContent = 'Unschedule';
        btn.addEventListener('click', () => {
          void handleScheduleAction('api/schedule/unschedule', r.roundid, 'Schedule cleared', btn);
        });
        row.appendChild(btn);
      } else {
        const status = document.createElement('span');
        status.className = 'dn-pill dn-mono';
        status.style.fontSize = '11px';
        status.textContent = `${r.heatsRun} run`;
        row.appendChild(status);
      }

      roundsEl.appendChild(row);
    }
  };

  const applySettings = (data: SettingsResponse): void => {
    populateForm(data);
    renderRounds(data.rounds);
    populateSim(data);
    populateLocal(data);
  };

  const loadSettings = async (): Promise<void> => {
    try {
      const res = await fetch('api/settings');
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        showToast(errData.message ?? 'Failed to load settings.');
        return;
      }
      const data = (await res.json()) as SettingsResponse;
      applySettings(data);
    } catch {
      showToast('Network error loading settings.');
    }
  };

  lanesSave?.addEventListener('click', async () => {
    const n = Number(lanesQuick?.value ?? 0);
    if (!Number.isInteger(n) || n < 1 || n > 12) {
      showToast('Enter a number of lanes from 1 to 12.');
      return;
    }
    lanesSave.disabled = true;
    try {
      const res = await fetch('api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ laneCount: n }),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        showToast(errData.message ?? 'Failed to set lanes.');
        return;
      }
      applySettings((await res.json()) as SettingsResponse);
      showToast(`Track set to ${n} lanes`);
    } catch {
      showToast('Network error saving settings.');
    } finally {
      lanesSave.disabled = false;
    }
  });

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      ...(lanesInput?.value ? { laneCount: Number(lanesInput.value) } : {}),
      trackLength: Number(trackLengthInput?.value ?? 0),
      nameStyle: Number(nameStyleSelect?.value ?? 0),
      usePoints: Boolean(usePointsInput?.checked),
      dropSlowest: Boolean(dropSlowestInput?.checked),
      useMasterSched: Boolean(masterSchedInput?.checked),
    };

    try {
      const res = await fetch('api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        showToast(errData.message ?? 'Failed to save settings.');
        return;
      }
      const updated = (await res.json()) as SettingsResponse;
      applySettings(updated);
      showToast('Settings saved');
    } catch {
      showToast('Network error saving settings.');
    }
  });

  // ---- The timer on this computer: saved as soon as anything changes ----
  const local = {
    enabled: document.getElementById('dn-local-timer-enabled') as HTMLInputElement | null,
    label: document.getElementById('dn-local-timer-enabled-label'),
    status: document.getElementById('dn-local-timer-status'),
    port: document.getElementById('dn-local-timer-port') as HTMLSelectElement | null,
    model: document.getElementById('dn-local-timer-model') as HTMLSelectElement | null,
  };
  let localRefresh: number | null = null;

  const fillSelect = (el: HTMLSelectElement, options: [string, string][], value: string) => {
    if (document.activeElement === el) return;
    el.replaceChildren(...options.map(([v, label]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      return o;
    }));
    el.value = value;
  };

  function populateLocal(data: SettingsResponse): void {
    const t = data.localTimer;
    if (!t || !local.enabled) return;
    local.enabled.checked = t.enabled;
    if (local.label) local.label.textContent = t.enabled ? 'On' : 'Off';
    if (local.port) {
      const ports: [string, string][] = t.ports.map((p) => [p.path, p.label === p.path ? p.path : `${p.label} (${p.path})`]);
      if (t.chosenPort && !t.ports.some((p) => p.path === t.chosenPort)) ports.push([t.chosenPort, `${t.chosenPort} (not found)`]);
      fillSelect(local.port, [['', 'Any port (search them all)'], ...ports], t.chosenPort);
    }
    if (local.model) {
      fillSelect(local.model, [['', 'Recognize it automatically'], ...t.models.map((m) => [m.key, m.name] as [string, string])], t.chosenModel);
    }
    if (local.status) {
      const msg = t.state === 'connected'
        ? `Connected: ${t.model} on ${t.port}${t.identifier ? ` — ${t.identifier}` : ''}.`
        : t.state === 'searching'
          ? `Looking for the timer…${t.problem ? ` ${t.problem}` : ''}`
          : '';
      local.status.textContent = msg;
      local.status.hidden = msg === '';
    }
    // While it's looking, check back now and then
    if (t.enabled && t.state !== 'connected') {
      localRefresh ??= window.setInterval(() => void loadSettings(), 3000);
    } else if (localRefresh !== null) {
      window.clearInterval(localRefresh);
      localRefresh = null;
    }
  }

  const saveLocal = async (changes: Record<string, unknown>, message: string): Promise<void> => {
    try {
      const res = await fetch('api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localTimer: changes }),
      });
      const data = (await res.json().catch(() => ({}))) as SettingsResponse & { message?: string };
      if (!res.ok) {
        showToast(data.message ?? 'Failed to save the timer settings.');
        void loadSettings();
        return;
      }
      applySettings(data);
      showToast(message);
    } catch {
      showToast('Network error saving settings.');
    }
  };

  local.enabled?.addEventListener('change', () => {
    const on = local.enabled!.checked;
    void saveLocal({ enabled: on }, on ? 'Looking for the timer' : 'Timer off');
  });
  local.port?.addEventListener('change', () => void saveLocal({ port: local.port!.value }, 'Saved'));
  local.model?.addEventListener('change', () => void saveLocal({ model: local.model!.value }, 'Saved'));
  document.getElementById('dn-local-timer-form')?.addEventListener('submit', (e) => e.preventDefault());

  // ---- Simulated timer: saved as soon as anything changes ----
  const sim = {
    enabled: document.getElementById('dn-sim-enabled') as HTMLInputElement | null,
    label: document.getElementById('dn-sim-enabled-label'),
    notice: document.getElementById('dn-sim-notice'),
    start: document.getElementById('dn-sim-start') as HTMLSelectElement | null,
    delay: document.getElementById('dn-sim-delay') as HTMLInputElement | null,
    min: document.getElementById('dn-sim-min') as HTMLInputElement | null,
    max: document.getElementById('dn-sim-max') as HTMLInputElement | null,
    dnf: document.getElementById('dn-sim-dnf') as HTMLInputElement | null,
    tie: document.getElementById('dn-sim-tie') as HTMLInputElement | null,
  };

  function populateSim(data: SettingsResponse): void {
    const t = data.simulatedTimer;
    if (!t || !sim.enabled) return;
    sim.enabled.checked = t.enabled;
    if (sim.label) sim.label.textContent = t.enabled ? 'On' : 'Off';
    if (sim.start) sim.start.value = t.start;
    if (sim.delay) sim.delay.value = String(t.delay);
    if (sim.min) sim.min.value = String(t.minTime);
    if (sim.max) sim.max.value = String(t.maxTime);
    if (sim.dnf) sim.dnf.value = String(Math.round(t.dnfRate * 100));
    if (sim.tie) sim.tie.value = String(Math.round(t.tieRate * 100));
    if (sim.delay) sim.delay.disabled = t.start === 'remote';
    if (sim.notice) {
      const msg = t.offReason
        || (t.realTimerConnected && !t.enabled ? 'A real timer is connected, so the simulated timer can’t be turned on.' : '')
        || (t.enabled && t.start === 'remote' ? 'Start each heat with Start Heat on the Race Console.' : '');
      sim.notice.textContent = msg;
      sim.notice.hidden = msg === '';
    }
  }

  const saveSim = async (changes: Record<string, unknown>, message: string): Promise<void> => {
    try {
      const res = await fetch('api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ simulatedTimer: changes }),
      });
      const data = (await res.json().catch(() => ({}))) as SettingsResponse & { message?: string };
      if (!res.ok) {
        showToast(data.message ?? 'Failed to save the simulated timer.');
        void loadSettings();
        return;
      }
      applySettings(data);
      showToast(message);
    } catch {
      showToast('Network error saving settings.');
    }
  };

  sim.enabled?.addEventListener('change', () => {
    const on = sim.enabled!.checked;
    void saveSim({ enabled: on }, on ? 'Simulated timer on' : 'Simulated timer off');
  });
  sim.start?.addEventListener('change', () => void saveSim({ start: sim.start!.value }, 'Saved'));
  const numberField = (el: HTMLInputElement | null, key: string, scale = 1) => {
    el?.addEventListener('change', () => {
      const v = Number(el.value);
      if (el.value === '' || !Number.isFinite(v)) return;
      void saveSim({ [key]: v / scale }, 'Saved');
    });
  };
  numberField(sim.delay, 'delay');
  numberField(sim.min, 'minTime');
  numberField(sim.max, 'maxTime');
  numberField(sim.dnf, 'dnfRate', 100);
  numberField(sim.tie, 'tieRate', 100);
  document.getElementById('dn-sim-form')?.addEventListener('submit', (e) => e.preventDefault());

  void loadSettings();
}
