// /timer-test: check the timer before the race. Run test heats (they don't
// count), see each lane's time and place, mark empty lanes, change the
// timer's port, model and options, and watch its log.

import { ApiError, action, byId, checkbox, clear, dialog, failed, field, h, input, query, select } from './ui.ts';

interface TimerState {
  lanes: number;
  state: number;
  icon: string;
  'remote-start': boolean;
  'last-contact'?: number | string;
  message: string;
}
interface Poll {
  'current-heat': { now_racing: boolean; roundid: number; heat?: number; class?: string };
  'timer-state': TimerState;
  'timer-details': { type: string; human: string; ident: string; options: string };
  tt: {
    heat: number | string;
    mask: number | string;
    results: { lane: number | string; time?: number | string; place?: number | string }[];
  };
  cease?: boolean;
}
interface Flag { name: string; description: string; type: string; value: string }
interface Props { lanes: number; reverse: boolean; sendLogs: boolean }

const TEST_ROUNDID = -100;
const STATE_CLASS: Record<number, string> = { 1: 'err', 2: 'ok', 3: 'ok', 4: 'ok', 5: 'warn', 6: 'warn', 7: 'warn' };

export function initTimerTestPage(): void {
  const root = byId('dn-timer-test-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as Props;
  let lanes = props.lanes;
  let poll: Poll | null = null;
  let shownHeat = -1;
  let results: Poll['tt']['results'] = [];

  const status = h('div.dn-timer-status');
  const testing = checkbox('Run test heats (their results are not kept)', false, {
    onchange: (ev: Event) => void action('timer.test', { 'test-mode': (ev.target as HTMLInputElement).checked ? 1 : 0 }).catch(failed),
  });
  const startBtn = h('button.dn-btn.dn-btn-go', { type: 'button', hidden: true,
    onclick: () => void action('timer.remote-start').catch(failed) }, 'Start Heat');
  const laneCount = input({ type: 'number', min: 1, max: 20, value: lanes || '',
    onchange: async (ev: Event) => {
      lanes = Number((ev.target as HTMLInputElement).value) || 0;
      await action('settings.write', { 'n-lanes': lanes }).catch(failed);
      drawLanes();
    } });
  const reverse = checkbox('Lanes are numbered in reverse', props.reverse, {
    onchange: (ev: Event) => void action('settings.write', {
      'reverse-lanes': (ev.target as HTMLInputElement).checked ? 1 : 0, 'reverse-lanes-checkbox': 1 }).catch(failed),
  });
  const laneTable = h('tbody');
  const resultsNote = h('p.dn-kiosk-hint');
  const logText = h('pre.dn-timer-log');
  const logWhere = h('span.dn-kiosk-hint');
  const sendLogs = checkbox('The timer keeps a log of what it says (shown below)', props.sendLogs, {
    onchange: (ev: Event) => void action('settings.write', { 'timer-send-logs': (ev.target as HTMLInputElement).checked ? 1 : 0 }).catch(failed),
  });

  const drawLanes = () => {
    const mask = Number(poll?.tt.mask ?? 0);
    const inTest = poll?.['current-heat'].roundid === TEST_ROUNDID && poll['current-heat'].now_racing;
    if (results.length > 0 && shownHeat > 0) {
      resultsNote.textContent = `Showing times from test heat #${shownHeat}${inTest ? ` (next up: test heat #${poll?.['current-heat'].heat ?? '?'})` : ''}.`;
    } else if (inTest) {
      resultsNote.textContent = `Waiting for test heat #${poll?.['current-heat'].heat ?? '?'} — close the start gate, then drop it and trip each lane sensor.`;
    } else {
      resultsNote.textContent = 'Check "Run test heats" above to arm the timer and capture lane times.';
    }
    clear(laneTable, Array.from({ length: Math.max(lanes, 1) }, (_, i) => {
      const bit = 1 << i;
      const r = results.find((x) => Number(x.lane) === i + 1);
      const occupied = (mask & bit) === 0;
      const timeText = r?.time !== undefined && r.time !== ''
        ? (typeof r.time === 'number' ? r.time.toFixed(4) : String(r.time))
        : '';
      const placeText = r?.place !== undefined && r.place !== '' ? String(r.place) : '';
      return h('tr', null,
        h('td', null, String(i + 1)),
        h('td', null, h(`button.dn-btn${occupied ? '.dn-btn-primary' : ''}`, { type: 'button', onclick: async () => {
          try {
            await action('timer.test', { 'tt-mask': mask ^ bit });
            if (poll) poll.tt.mask = mask ^ bit;
            drawLanes();
          } catch (err) {
            failed(err);
          }
        } }, occupied ? 'Car' : 'Empty')),
        h('td.num', null, timeText),
        h('td.num', null, placeText));
    }));
  };

  const stateExplanation = (state: number, heat: Poll['current-heat'], inTest: boolean): string => {
    switch (state) {
      case 1:
        return 'No timer is connected yet. Switch on Track Timer on This Computer above, open Browser Timer in Chrome/Edge, or turn on Simulated Timer.';
      case 2:
        return 'Timer is connected and idle. Check "Run test heats" below to stage a test heat and verify gate and lane sensors.';
      case 3:
        return inTest
          ? `Test heat #${heat.heat ?? '?'} is staged on the timer. Close the start gate, then drop it and trip each lane's finish sensor to see times below.`
          : 'A race heat is staged on the timer and waiting for the start gate to drop.';
      case 4:
        return 'Start gate dropped — timer is running and waiting for cars to cross the finish sensors.';
      case 5:
        return 'Timer reported a problem or stopped answering. Check the cable, power, and Timer log on the right.';
      case 6:
        return 'Timer software connected and is probing serial ports to identify the track timer.';
      case 7:
        return 'Timer model was selected manually (cannot be auto-probed). Run a test heat to confirm it responds.';
      default:
        return '';
    }
  };

  const drawStatus = () => {
    if (!poll) return;
    const t = poll['timer-state'];
    const c = poll['current-heat'];
    const d = poll['timer-details'];
    const inTest = c.roundid === TEST_ROUNDID && c.now_racing;
    testing.box.checked = inTest;
    startBtn.hidden = !inTest || !t['remote-start'];
    const explanation = stateExplanation(t.state, c, inTest);
    const activeHeat = inTest
      ? `Test heat #${c.heat ?? '?'}`
      : c.now_racing ? `${c.class ? `${c.class} ` : ''}heat #${c.heat ?? '?'}` : 'Idle';
    const lc = Number(t['last-contact']);
    const heartbeat = Number.isFinite(lc) && lc > 0
      ? `Last heartbeat: ${Math.max(0, Math.floor(Date.now() / 1000) - lc)}s ago`
      : '';
    const summary = t.state !== 1
      ? [`Active: ${activeHeat}`, `Lanes: ${t.lanes || lanes || '?'}`,
          `Start: ${t['remote-start'] ? 'Automatic gate release' : 'Manual gate'}`, heartbeat].filter(Boolean).join(' · ')
      : '';
    clear(status,
      h('div', { style: 'display:flex;align-items:center;gap:10px' },
        h(`span.dn-dot.${STATE_CLASS[t.state] ?? 'warn'}`), h('strong', null, t.message)),
      explanation ? h('p.dn-kiosk-hint', null, explanation) : null,
      summary ? h('div.dn-kiosk-hint', null, summary) : null,
      [d.human || d.type, d.ident, d.options].filter(Boolean).map((line) => h('div.dn-kiosk-hint', null, line)));
  };

  const timerSettings = async () => {
    let data: { ports?: string; devices: { name: string; description: string }[]; flags: Flag[] };
    try {
      data = await query('timer.settings') as unknown as typeof data;
    } catch (err) {
      failed(err);
      return;
    }
    const ports = (data.ports ?? '').split(',').filter(Boolean);
    const portSel = select([['', 'Choose automatically'], ...ports.map((p): [string, string] => [p, p])], '', {
      onchange: (ev: Event) => void action('timer.assign-port', { port: (ev.target as HTMLSelectElement).value }).catch(failed),
    });
    const deviceSel = select([['', 'Choose automatically'], ...data.devices.map((d): [string, string] => [d.name, d.description])], '', {
      onchange: (ev: Event) => void action('timer.assign-device', { device: (ev.target as HTMLSelectElement).value }).catch(failed),
    });
    const flagRows = data.flags.map((f) => {
      let control: HTMLElement;
      if (f.type === 'bool') {
        control = checkbox('', f.value !== 'false', {
          onchange: (ev: Event) => void action('timer.assign-flag', { flag: f.name, value: (ev.target as HTMLInputElement).checked ? 'true' : 'false' }).catch(failed),
        }).label;
      } else if (['string', 'int', 'long'].includes(f.type)) {
        control = input({ value: f.value, onchange: (ev: Event) =>
          void action('timer.assign-flag', { flag: f.name, value: (ev.target as HTMLInputElement).value }).catch(failed) });
      } else {
        control = h('span', null, f.value);
      }
      return h('tr', null, h('td', null, h('strong', null, f.name), h('div.sub', null, f.description)), h('td', null, control));
    });
    void dialog({
      title: 'Advanced timer flags',
      wide: true,
      body: ports.length || data.devices.length || data.flags.length
        ? [h('p', null, 'These go to the timer the next time it checks in.'),
          ports.length ? field('Serial port', portSel) : null,
          data.devices.length ? field('Timer model', deviceSel) : null,
          data.flags.length ? h('div.dn-table-wrap', null, h('table.dn-table', null, h('tbody', null, flagRows))) : null]
        : h('p', null, "The timer hasn't reported any extra device flags yet. Connect a timer first."),
    });
  };

  clear(root,
    h('div.dn-coord-grid', null,
      h('div.dn-stack', null,
        h('div.dn-card.dn-stack', null, h('h2.dn-section-title', null, 'Live Timer Status'), status,
          h('div.dn-toolbar', null, h('button.dn-btn', { type: 'button', onclick: timerSettings }, 'Advanced Device Flags…'))),
        h('div.dn-card.dn-stack', null,
          h('h2.dn-section-title', null, 'Test heats'),
          testing.label,
          h('div.dn-form-row', null, field('Lanes on the track', laneCount), h('div', null, reverse.label)),
          h('p.dn-kiosk-hint', null, 'Tap a lane to mark it empty or with a car. Results show here as the timer reports them.'),
          resultsNote,
          h('div.dn-table-wrap', null, h('table.dn-table', null,
            h('thead', null, h('tr', null, h('th', null, 'Lane'), h('th', null, 'Car?'), h('th.num', null, 'Time'), h('th.num', null, 'Place'))),
            laneTable)),
          h('div.dn-toolbar', null, startBtn))),
      h('div.dn-card.dn-stack', null,
        h('h2.dn-section-title', null, 'Timer log'),
        sendLogs.label, logWhere, logText)));
  drawLanes();

  const tick = async () => {
    try {
      poll = await query('poll.timer.test') as unknown as Poll;
      if (lanes === 0 && poll['timer-state'].lanes > 0) {
        lanes = poll['timer-state'].lanes;
        laneCount.value = String(lanes);
      }
      const heatNum = Number(poll.tt.heat ?? -1);
      if (heatNum !== shownHeat) {
        shownHeat = heatNum;
        results = [];
      }
      for (const r of poll.tt.results) {
        const at = results.findIndex((x) => Number(x.lane) === Number(r.lane));
        if (at >= 0) results[at] = { ...results[at], ...r };
        else results.push(r);
      }
      drawStatus();
      drawLanes();
    } catch {
      // Keep trying
    }
  };
  void tick();
  setInterval(() => void tick(), 1000);

  let seek = 0;
  const readLog = async () => {
    let wait = 1000;
    try {
      const data = await query('timer.log', { seek });
      if (typeof data['log-file-name'] === 'string') logWhere.textContent = `Log file: ${data['log-file-name']}`;
      if (typeof data['file-data'] === 'string' && data['file-data']) {
        const atBottom = logText.scrollTop + logText.clientHeight >= logText.scrollHeight - 8;
        logText.append(document.createTextNode(data['file-data']));
        if (atBottom) logText.scrollTop = logText.scrollHeight;
        wait = 100;
      }
      seek = Number(data['file-size'] ?? 0);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'nolog') {
        logWhere.textContent = 'No timer log yet. It appears here once the timer has said something.';
        wait = 10000;
      }
    }
    setTimeout(() => void readLog(), wait);
  };
  void readLog();
}
