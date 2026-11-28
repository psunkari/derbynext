// /finish: the finish line for a race with no timer. A helper's phone shows
// the heat's cars; tap them in the order they cross the line, then Save.
// The phone stands in for the timer, and racing moves on to the next heat.

import type { LiveLaneEntry, LiveRaceState } from './types.ts';
import { byId, clear, failed, h, toast } from './ui.ts';

const ORDINAL = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th', '11th', '12th'];

export function initFinishPage(): void {
  const root = byId('dn-finish-root');
  if (!root) return;
  let state: LiveRaceState | null = null;
  let heatKey = '';
  let order: number[] = []; // lanes, in finishing order
  let saving = false;

  const cars = (): LiveLaneEntry[] => (state?.lanes ?? []).filter((l) => l.carNumber !== null && l.carNumber !== '');

  const save = async () => {
    if (!state || saving) return;
    saving = true;
    draw();
    try {
      const res = await fetch('api/race/results', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          roundid: state.roundid,
          heat: state.heat,
          lanes: order.map((lane, i) => ({ lane, place: i + 1 })),
        }),
      });
      const reply = await res.json().catch(() => ({})) as LiveRaceState & { message?: string };
      if (!res.ok) throw new Error(reply.message ?? 'The results were not saved.');
      toast(`Heat ${state.heat} saved`);
      order = [];
      show(reply);
    } catch (err) {
      failed(err);
    } finally {
      saving = false;
      draw();
    }
  };

  const draw = () => {
    if (!state || state.heat <= 0 || state.roundid <= 0) {
      clear(root, h('div.dn-finish-wait', null,
        h('div.dn-finish-big', null, 'Waiting for racing'),
        h('p', null, 'The cars for each heat show here once the coordinator starts racing.')));
      return;
    }
    const list = cars();
    const all = list.length > 0 && order.length === list.length;
    const head = h('div.dn-finish-head', null,
      h('div', null, h('div.dn-finish-group', null, state.className),
        h('div.dn-finish-big', null, `Heat ${state.heat}`, h('small', null, ` of ${state.numberOfHeats}`))),
      state.nowRacing ? null : h('span.dn-pill', null, 'Racing is paused'));
    const lanes = h('div.dn-finish-lanes', null, list.map((l) => {
      const at = order.indexOf(l.lane);
      const btn = h(`button.dn-finish-car${at >= 0 ? '.placed' : ''}`, { type: 'button' },
        h('span.dn-finish-lane', null, `Lane ${l.lane}`),
        h('span.dn-finish-num', null, `#${l.carNumber}`),
        h('span.dn-finish-name', null, l.name),
        h('span.dn-finish-place', null, at >= 0 ? ORDINAL[at] ?? String(at + 1) : ''));
      btn.addEventListener('click', () => {
        // Tap to place next; tap a placed car to take it (and those after it) back
        order = at >= 0 ? order.slice(0, at) : [...order, l.lane];
        draw();
      });
      return btn;
    }));
    const saveBtn = h('button.dn-btn.dn-btn-primary.dn-finish-save', { type: 'button', disabled: order.length === 0 || saving },
      saving ? 'Saving…' : all ? 'Save' : order.length ? `Save (${list.length - order.length} didn't finish)` : 'Tap the cars in finishing order');
    saveBtn.addEventListener('click', () => void save());
    const restart = h('button.dn-btn', { type: 'button', disabled: order.length === 0 }, 'Start over');
    restart.addEventListener('click', () => { order = []; draw(); });
    clear(root, head, lanes, h('div.dn-finish-actions', null, restart, saveBtn));
  };

  const show = (next: LiveRaceState) => {
    const key = `${next.roundid}/${next.heat}`;
    if (key !== heatKey) {
      heatKey = key;
      order = [];
    }
    state = next;
    draw();
  };

  const load = async () => {
    try {
      const res = await fetch('api/race/state');
      if (res.ok) show(await res.json() as LiveRaceState);
    } catch {
      // Offline for a moment; the next change or poll tries again
    }
  };
  window.addEventListener('dn:state', (ev) => show((ev as CustomEvent<LiveRaceState>).detail));
  window.addEventListener('dn:change', () => void load());
  setInterval(() => void load(), 10000);
  draw();
  void load();
}
