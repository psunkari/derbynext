// Timer connection & simulation controls (Track Timer on This Computer + Simulated Timer),
// rendered on the unified Timer hub (/timer-test).

import type { SettingsResponse } from './types.ts';

export function initSettingsPage(showToast: (msg: string) => void): void {
  const localForm = document.getElementById('dn-local-timer-form');
  const simForm = document.getElementById('dn-sim-form');
  if (!localForm && !simForm) return;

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

  const applySettings = (data: SettingsResponse): void => {
    populateSim(data);
    populateLocal(data);
  };

  const loadSettings = async (): Promise<void> => {
    try {
      const res = await fetch('api/settings');
      if (!res.ok) return;
      applySettings((await res.json()) as SettingsResponse);
    } catch {
      // Ignore transient network errors
    }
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
  localForm?.addEventListener('submit', (e) => e.preventDefault());

  const sim = {
    enabled: document.getElementById('dn-sim-enabled') as HTMLInputElement | null,
    label: document.getElementById('dn-sim-enabled-label'),
    notice: document.getElementById('dn-sim-notice'),
    details: document.getElementById('dn-sim-details') as HTMLDetailsElement | null,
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
    if (sim.details && t.enabled) sim.details.open = true;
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
  simForm?.addEventListener('submit', (e) => e.preventDefault());

  void loadSettings();
}
