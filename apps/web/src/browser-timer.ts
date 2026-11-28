// /timer: run the track timer from this browser, over the timer's USB cable
// (Web Serial: Chrome or Edge on a computer). For a race whose DerbyNext is
// hosted somewhere else, or any computer that isn't the server: this page
// finds the timer and races it with the same engine and conversation the
// server uses for a timer plugged into it (apps/server/src/timer).
//
// When the connection to DerbyNext drops, heats keep finishing: their
// results wait here (kept in the browser, in case the page reloads) and go as
// soon as DerbyNext can be reached again.

import { useClock, clock } from '../../server/src/timer/clock.ts';
import { isResult, TimerClient } from '../../server/src/timer/client.ts';
import type { PortChoice, TimerHost } from '../../server/src/timer/client.ts';
import { PROFILES } from '../../server/src/timer/profiles.ts';
import type { Fields, TimerReply } from '../../server/src/timer/protocol.ts';
import { clear, h, select } from './ui.ts';
import { namePorts, openWebSerialPort, webSerial, workerClock } from './web-serial.ts';
import type { SerialPortLike } from './web-serial.ts';

const ROOT_ID = 'dn-timer-root';
const TICK_MS = 250;
const SEND_TIMEOUT_MS = 8000;
const LOG_EVERY_MS = 2000;
const MAX_LOG = 200_000;
const MAX_MESSAGES = 60;
const STORE = { model: 'derbynext-timer-model', port: 'derbynext-timer-port', outbox: 'derbynext-timer-outbox' };

const stored = (key: string): string => { try { return localStorage.getItem(key) ?? ''; } catch { return ''; } };
const store = (key: string, value: string): void => {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // private window: nothing kept
  }
};

/** Results that hadn't reached DerbyNext when the page closed. */
function savedOutbox(): Fields[] {
  try {
    const saved = JSON.parse(stored(STORE.outbox) || '[]') as Fields[];
    return Array.isArray(saved) ? saved.filter((f) => Array.isArray(f) && isResult(f)) : [];
  } catch {
    return [];
  }
}

/** One timer-message to DerbyNext; null when it can't be reached. */
async function post(fields: Fields): Promise<TimerReply | null> {
  let res: Response;
  try {
    res = await fetch('api/actions/timer-message', {
      method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (res.status >= 500 || res.status === 413) return null;
  const reply = await res.json().catch(() => null) as TimerReply | null;
  if (!reply || typeof reply !== 'object') return null;
  reply['remote-log'] = Boolean(reply['remote-log']);
  return reply;
}

export function initBrowserTimerPage(): void {
  const root = document.getElementById(ROOT_ID);
  if (!root) return;
  const maybeSerial = webSerial();
  if (!maybeSerial) {
    clear(root, h('div.dn-callout', null, h('strong', null, "This browser can't reach a serial port."),
      window.isSecureContext
        ? ' Open this page in Chrome or Edge on a computer (not a phone or tablet), or plug the timer into the computer running DerbyNext and switch on Track Timer on This Computer in Settings.'
        : ` Web Serial only works on a secure page. Open https://${location.host}${location.pathname} instead.`));
    return;
  }
  const serial = maybeSerial;
  const worker = workerClock();
  if (worker) useClock(worker);

  let ports = new Map<string, SerialPortLike>();
  let enabled = false;
  let model = stored(STORE.model);
  let chosenPort = stored(STORE.port);
  const messages: string[] = [];
  let logBuffer = '';

  const note = (line: string) => {
    console.log(line);
    messages.unshift(`${new Date().toLocaleTimeString()}  ${line}`);
    messages.length = Math.min(messages.length, MAX_MESSAGES);
    drawMessages();
  };

  const notifyDisconnected = () => {
    const body = new URLSearchParams([['message', 'DISCONNECTED']]);
    if (!navigator.sendBeacon?.('api/actions/timer-message', body)) {
      void fetch('api/actions/timer-message', { method: 'POST', body, keepalive: true }).catch(() => {});
    }
  };

  const host: TimerHost = {
    interfaceName: 'derbynext-browser',
    send: post,
    async ports(): Promise<PortChoice> {
      const names = [...ports.keys()];
      return {
        ports: chosenPort && ports.has(chosenPort) ? [chosenPort] : names,
        open: (name, params) => {
          const port = ports.get(name);
          if (!port) throw new Error(`${name} isn't plugged in`);
          return openWebSerialPort(name, port, params);
        },
      };
    },
    chosenModel: () => model,
    chosenPort: () => (chosenPort && ports.has(chosenPort) ? chosenPort : ''),
    assignModel: (key) => { model = key; store(STORE.model, key); modelSelect.value = key; },
    assignPort: (name) => { chosenPort = ports.has(name) ? name : ''; store(STORE.port, chosenPort); drawPorts(); },
    log: note,
    io: (dir, text, sendLogs) => {
      if (!sendLogs) return;
      logBuffer += `${new Date().toISOString()} ${dir} ${text}\n`;
      if (logBuffer.length > MAX_LOG) logBuffer = logBuffer.slice(-MAX_LOG);
    },
    identity: (name) => {
      const info = ports.get(name)?.getInfo();
      return info?.usbVendorId !== undefined
        ? [['vid', String(info.usbVendorId)], ['pid', String(info.usbProductId ?? 0)]] : [];
    },
    saveOutbox: (outbox) => store(STORE.outbox, outbox.length ? JSON.stringify(outbox) : ''),
    disconnected: notifyDisconnected,
    changed: () => draw(),
  };
  const timer = new TimerClient(host, savedOutbox());

  // ---- the page ----
  const status = h('div#dn-timer-status.dn-timer-status');
  const connection = h('div#dn-timer-connection.dn-timer-status');
  const racing = h('div#dn-timer-racing.dn-stack');
  const messageList = h('div#dn-timer-messages.dn-timer-messages');
  const portList = h('ul.dn-timer-list');
  const modelSelect = select([['', 'Any (find it)'],
    ...PROFILES.map((p) => [p.key, p.prober ? p.name : `${p.name} (choose to use)`] as [string, string])], model, {
    onchange: () => {
      model = modelSelect.value;
      store(STORE.model, model);
      timer.searchNow();
    },
  });
  const connect = h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: async () => {
    // Chrome asks which port; the answer is remembered for this site
    const port = await serial.requestPort().catch(() => null);
    await refreshPorts();
    if (port) {
      const name = [...ports].find(([, p]) => p === port)?.[0] ?? '';
      chosenPort = '';
      store(STORE.port, '');
      note(`Port added: ${name}`);
    }
    start();
  } }, 'Connect a Timer…');
  const stopButton = h('button.dn-btn', { type: 'button', onclick: () => { enabled = !enabled; if (enabled) timer.searchNow(); draw(); } }, 'Stop');

  clear(root,
    h('div.dn-callout', { style: 'border-left:4px solid var(--dn-warning)' },
      h('strong', null, 'Do not close this window or tab while racing — closing it will disconnect the track timer.'),
      h('span', { style: 'color:var(--dn-muted)' },
        'It keeps running in the background while you use DerbyNext in other tabs or windows.')),
    h('div.dn-coord-grid', null,
      h('div.dn-stack', null,
        h('div.dn-card.dn-stack', null,
          h('h2.dn-section-title', null, 'Track timer'), status,
          h('div.dn-toolbar', null, connect, stopButton)),
        h('div.dn-card.dn-stack', null, h('h2.dn-section-title', null, 'Connection to DerbyNext'), connection),
        h('div.dn-card.dn-stack', null, h('h2.dn-section-title', null, 'Timer status'), racing),
        h('div.dn-card.dn-stack', null, h('h2.dn-section-title', null, 'Debug log'), messageList)),
      h('div.dn-stack', null,
        h('div.dn-card.dn-stack', null, h('h2.dn-section-title', null, 'Serial ports'),
          h('p.dn-kiosk-hint', null, 'Ports this site may use. Tap one to use only it; tap it again to try them all.'),
          portList),
        h('div.dn-card.dn-stack', null, h('h2.dn-section-title', null, 'Timer model'),
          h('p.dn-kiosk-hint', null, 'Most timers are found by asking each model in turn. A few can\'t be asked: choose those here.'),
          modelSelect))));

  function drawPorts(): void {
    const device = timer.device;
    clear(portList, ports.size === 0
      ? h('li.undiscoverable', null, 'None yet: plug in the timer, then Connect a Timer.')
      : [...ports.keys()].map((name) => h(`li${device?.port.port.name === name ? '.chosen' : ''}${chosenPort === name ? '.user-chosen' : ''}`, {
        onclick: () => {
          chosenPort = chosenPort === name ? '' : name;
          store(STORE.port, chosenPort);
          timer.searchNow();
          drawPorts();
        },
      }, name)));
  }

  function drawMessages(): void {
    clear(messageList, messages.length === 0 ? h('p.dn-kiosk-hint', null, 'Nothing yet.') : messages.map((m) => h('div', null, m)));
  }

  const dotted = (dot: 'ok' | 'warn' | 'err', label: string, detail?: string) => [
    h('div', { style: 'display:flex;align-items:center;gap:8px' }, h(`span.dn-dot.${dot}`), h('strong', null, label)),
    detail ? h('p', null, detail) : null,
  ];

  let lastDrawn = '';
  function draw(): void {
    const d = timer.device;
    const state = d?.sm.state ?? '';
    const key = JSON.stringify([enabled, !!d, state, timer.searching, timer.problem, timer.online, timer.waiting,
      timer.refusal, timer.competing, timer.staged, timer.lastFinished?.heat, timer.lastFinished?.roundid, ports.size, chosenPort]);
    if (key === lastDrawn) return;
    lastDrawn = key;
    stopButton.textContent = enabled ? 'Stop' : 'Start';
    if (!enabled) clear(status, dotted('err', 'Stopped', 'Start to look for the timer again.'));
    else if (d) clear(status, dotted('ok', `${d.profile.name} on ${d.port.port.name}`, d.identifier || undefined));
    else if (ports.size === 0) clear(status, dotted('err', 'No timer yet', 'Plug the timer into this computer, then Connect a Timer and choose its port.'));
    else clear(status, dotted('warn', timer.searching ? 'Looking for the timer…' : 'Timer not connected', timer.problem || undefined));

    const waiting = timer.waiting > 0 ? `${timer.waiting} message${timer.waiting === 1 ? '' : 's'} waiting to be sent.` : '';
    if (timer.refusal === 'Not authorized' || /authoriz/i.test(timer.refusal)) {
      clear(connection, dotted('err', 'DerbyNext refused the timer',
        'Sign in as the Race Coordinator in your main DerbyNext tab, then reload this window.'));
    } else if (!timer.online) {
      clear(connection, dotted('err', "Can't reach DerbyNext",
        `Racing goes on: results wait here and are sent when the connection is back. ${waiting}`));
    } else if (timer.competing) {
      clear(connection, dotted('warn', 'Another timer is connected',
        `DerbyNext is also hearing from ${timer.competing}. Use one timer: close the other page, or switch off Track Timer on This Computer.`));
    } else {
      clear(connection, dotted('ok', d ? 'Connected' : 'Reachable', [waiting, timer.refusal ? `Last refused: ${timer.refusal}` : ''].filter(Boolean).join(' ') || undefined));
    }

    const staged = timer.staged;
    const last = timer.lastFinished;
    const lanes = (count: number, mask: number, times?: (string | undefined)[], places?: number[]) =>
      h(`div.dn-timer-lanes${times ? '.last' : ''}`, null, Array.from({ length: count }, (_, i) =>
        h(`span.rlane${(mask & (1 << i)) === 0 ? '.masked' : ''}`, null,
          times ? (times[i] ? `${times[i]}${places?.[i] ? ` (${places[i]})` : ''}` : '–') : String(i + 1))));
    const what: Record<string, string> = { IDLE: 'Waiting for a heat', MARK: 'Gate open', SET: 'Ready to race', RUNNING: 'Racing…' };
    clear(racing,
      staged ? h('div.dn-timer-heat', null, `${staged.class}${staged.round > 1 ? `, round ${staged.round}` : ''}, heat ${staged.heat}`)
        : h('p.dn-kiosk-hint', null, 'No heat staged yet: start racing from the Race Console.'),
      d ? h('div', null, what[state] ?? state) : null,
      staged ? lanes(staged.lanes, staged['lane-mask']) : null,
      last ? [h('div.dn-kiosk-hint', null, `Last result: heat ${last.heat}`),
        lanes(last.lanes.length, last.lanes.reduce((m, r, i) => (r ? m | (1 << i) : m), 0),
          last.lanes.map((r) => r?.time), last.lanes.map((r) => r?.place ?? 0))] : null);
    drawPorts();
  }

  async function refreshPorts(): Promise<void> {
    ports = namePorts(await serial.getPorts());
    if (chosenPort && !ports.has(chosenPort)) chosenPort = '';
    draw();
  }

  function start(): void {
    enabled = true;
    timer.searchNow();
    draw();
  }

  // The timer's log, when the race asks for it (Timer Test)
  const sendLog = async () => {
    if (logBuffer) {
      const body = logBuffer;
      logBuffer = '';
      const ok = await fetch('timer-log', { method: 'POST', body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) })
        .then((r) => r.ok).catch(() => false);
      if (!ok) logBuffer = (body + logBuffer).slice(-MAX_LOG);
    }
    clock.setTimeout(() => void sendLog(), LOG_EVERY_MS);
  };

  const loop = () => {
    void timer.tick(enabled);
    draw();
    clock.setTimeout(loop, TICK_MS);
  };

  // Keep the screen awake while the timer's connected (only while the page is showing)
  let wakeLock: { release(): Promise<void> } | null = null;
  const wake = async () => {
    const want = enabled && !!timer.device && document.visibilityState === 'visible';
    const nav = navigator as unknown as { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } };
    if (want && !wakeLock && nav.wakeLock) wakeLock = await nav.wakeLock.request('screen').catch(() => null);
    else if (!want && wakeLock) {
      await wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  };
  document.addEventListener('visibilitychange', () => { wakeLock = null; void wake(); });
  setInterval(() => void wake(), 5000);

  window.addEventListener('beforeunload', (event) => {
    if (timer.device || timer.waiting > 0) event.preventDefault();
  });
  window.addEventListener('pagehide', () => {
    if (timer.device) notifyDisconnected();
    void timer.disconnect();
  });
  // A port this site may use plugged in (or back in)
  serial.addEventListener('connect', () => { void refreshPorts().then(() => timer.searchNow()); });
  serial.addEventListener('disconnect', () => { void refreshPorts(); });

  drawMessages();
  void refreshPorts().then(() => {
    // Ports chosen before: look for the timer straight away
    if (ports.size > 0) start();
    if (timer.waiting > 0) note(`${timer.waiting} result${timer.waiting === 1 ? '' : 's'} from before still to send.`);
    loop();
    void sendLog();
  });
}
