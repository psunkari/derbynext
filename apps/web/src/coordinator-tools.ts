// The Race Console's rounds, heat tools and replay controls: make and
// schedule rounds (follow-on, aggregate and "grand final" rounds), race,
// reschedule, unschedule, delete or clear a round, fix up heats (discard
// results, rerun the last heat, undo a rerun), start the playlist, leave
// timer test mode, and run instant replay.

import { act } from './calls.ts';
import {
  action, byId, checkbox, clear, confirmDialog, dialog, failed, field, h, input, onRaceChange, query, select, toast,
} from './ui.ts';
import type { KnownAction } from './ui.ts';
import type { Undo } from './ui.ts';

interface Round {
  roundid: number; classid: number; class: string; round: number; aggregate: boolean; roster_size: number; passed: number;
  unscheduled: number; adjustments: unknown[]; heats_scheduled: number; heats_run: number; name: string;
}
interface ClassInfo { classid: number; name: string; count: number; nrounds: number; subgroups: { rankid: number; name: string }[] }
interface Poll {
  'current-heat': { now_racing: boolean; roundid: number; heat: number | null; class: string };
  'timer-state': { state: number; message: string; 'remote-start': boolean };
  'replay-state': { connected: boolean; message: string; state: number };
  'last-heat': string;
  rounds: Round[];
  classes: ClassInfo[];
  'ready-aggregate': { classid: number; by_subgroup?: boolean; name?: string; class?: string }[];
}
interface Props {
  runsPerLane?: number; useSubgroups: boolean; hasPlaylist: boolean; replay: { skipback: string; showings: string; rate: string } }

const TEST_ROUNDID = -100;

export function initCoordinatorTools(): void {
  const roundsBox = byId('dn-coord-rounds-manager');
  const toolsBox = byId('dn-coord-tools');
  if (!roundsBox || !toolsBox) return;
  const props = JSON.parse(roundsBox.dataset.props ?? '{}') as Props;
  let poll: Poll | null = null;

  const run = async (name: KnownAction, values: Parameters<typeof action>[1] = {}, done?: string, undo?: Undo) => {
    try {
      await action(name, values);
      if (done) toast(done, 'ok', undo && { ...undo, run: async () => { await undo.run(); await load(); } });
    } catch (err) {
      failed(err);
    }
    await load();
  };

  const schedule = (r: Round) => {
    const reps = select([1, 2, 3, 4, 5, 6].map((n): [string, string] => [String(n), `${n} time${n === 1 ? '' : 's'} in each lane`]), String(props.runsPerLane ?? 1));
    void dialog({
      title: `Schedule ${r.name}`,
      body: [h('p', null, `${r.passed} of ${r.roster_size} racers have passed inspection; they're scheduled now and late arrivals can be added later.`),
        field('Each racer races', reps)],
      ok: { label: 'Make Schedule', run: async () => {
        await action('schedule.generate', { roundid: r.roundid, n_times_per_lane: Number(reps.value) });
        await load();
      } },
    });
  };

  const newRound = () => {
    if (!poll) return;
    const completed = poll.rounds.filter((r) => r.heats_scheduled > 0 && r.heats_run >= r.heats_scheduled);
    const topField = input({ type: 'number', min: 1, value: 3 });
    const bucketed = checkbox('Take that many from each group (not overall)', false);
    const kinds: [string, string][] = [];
    for (const r of completed) kinds.push([`follow:${r.roundid}`, `Next round from ${r.name}`]);
    for (const a of poll['ready-aggregate']) kinds.push([`agg:${a.classid}`, `First round of ${a.name ?? a.class ?? 'the aggregate group'}`]);
    kinds.push(['grand', 'A final round from several groups ("Grand Finals")']);
    const kind = select(kinds, kinds[0]![0]);
    const name = input({ value: 'Grand Finals' });
    const bySub = checkbox('Choose subgroups instead of rounds', false);
    const roundBoxes = completed.map((r) => ({ classid: r.classid, ...checkbox(r.name, true) }));
    const subBoxes = poll.classes.flatMap((c) => c.subgroups.map((s) => ({ rankid: s.rankid, ...checkbox(`${c.name} · ${s.name}`, false) })));
    const roundList = h('div.dn-kiosk-groups', null, roundBoxes.map((b) => b.label));
    const subList = h('div.dn-kiosk-groups', null, subBoxes.map((b) => b.label));
    const grand = h('div.dn-stack', null, field('Name', name), props.useSubgroups ? bySub.label : null,
      field('Made from', h('div', null, roundList, subList)));
    const sync = () => {
      grand.hidden = kind.value !== 'grand';
      roundList.hidden = bySub.box.checked;
      subList.hidden = !bySub.box.checked;
    };
    kind.addEventListener('change', sync);
    bySub.box.addEventListener('change', sync);
    sync();
    void dialog({
      title: 'New round',
      wide: true,
      body: [h('p', null, 'A new round races the fastest racers from earlier rounds.'),
        field('Make', kind), field('Racers in the new round', topField), bucketed.label, grand],
      ok: { label: 'Make Round', run: async () => {
        const top = Number(topField.value) || 0;
        const common = { top, bucketed: bucketed.box.checked ? 1 : 0 };
        if (kind.value.startsWith('follow:')) {
          await action('roster.new', { ...common, roundid: Number(kind.value.slice(7)) });
        } else if (kind.value.startsWith('agg:')) {
          await action('roster.new', { ...common, classid: Number(kind.value.slice(4)) });
        } else {
          const values: Record<string, string | number> = { ...common, classname: name.value.trim() || 'Grand Finals' };
          const chosen = bySub.box.checked
            ? subBoxes.filter((b) => b.box.checked).map((b) => `rankid_${b.rankid}`)
            : roundBoxes.filter((b) => b.box.checked).map((b) => `classid_${b.classid}`);
          if (chosen.length < 1) throw new Error('Choose what the final round is made from.');
          for (const k of chosen) values[k] = 'on';
          await action('roster.new', values);
        }
        await load();
        toast('Round made; schedule it to race');
      } },
    });
  };

  const roundRow = (r: Round) => {
    const current = poll?.['current-heat'].roundid === r.roundid;
    const scheduled = r.heats_scheduled > 0;
    const done = scheduled && r.heats_run >= r.heats_scheduled;
    const status = !scheduled ? `${r.passed} of ${r.roster_size} checked in · not scheduled`
      : `${r.heats_run} of ${r.heats_scheduled} heats run${r.unscheduled ? ` · ${r.unscheduled} late arrival${r.unscheduled === 1 ? '' : 's'}` : ''}`;
    const buttons: HTMLElement[] = [];
    if (!scheduled && r.passed > 1) buttons.push(h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: () => schedule(r) }, 'Schedule'));
    if (scheduled && !current) {
      buttons.push(h('button.dn-btn', { type: 'button', onclick: () => run('heat.select', { roundid: r.roundid, heat: 1, now_racing: 1 }) },
        done ? 'Show' : 'Race'));
    }
    if (scheduled && (r.unscheduled > 0 || (r.adjustments?.length ?? 0) > 0) && !done) {
      buttons.push(h('button.dn-btn', { type: 'button', onclick: () => run('schedule.reschedule', { roundid: r.roundid }, 'Rescheduled') }, 'Reschedule'));
    }
    const more = select([['', 'More…'],
      ...(scheduled && r.heats_run === 0 ? [['unschedule', 'Remove the schedule'] as [string, string]] : []),
      ...(r.heats_run > 0 ? [['purge', 'Discard all its results'] as [string, string]] : []),
      ...(r.round > 1 || r.aggregate ? [['delete', 'Delete the round'] as [string, string]] : [])], '', {
      style: 'width:auto',
      onchange: async (ev: Event) => {
        const sel = ev.target as HTMLSelectElement;
        const v = sel.value;
        sel.value = '';
        if (v === 'unschedule' && await confirmDialog('Remove the schedule?', `Remove the heats of ${r.name}? You can schedule it again.`, 'Remove')) {
          await run('schedule.unschedule', { roundid: r.roundid });
        } else if (v === 'purge' && await confirmDialog('Discard results?', `Discard every result in ${r.name}? This can't be undone.`, 'Discard', true)) {
          await run('database.purge', { purge: 'results', roundid: r.roundid });
        } else if (v === 'delete' && await confirmDialog('Delete round?', `Delete ${r.name} and its roster?`, 'Delete', true)) {
          await run('roster.delete', { roundid: r.roundid });
        }
      },
    });
    return h(`div.dn-list-item.dn-round-item${current ? '.dn-coord-current' : ''}`, null,
      h('div.grow', null, h('div', null, h('strong', null, r.name), current ? h('span.dn-badge.ok', { style: 'margin-left:6px' }, 'Now') : null,
        done ? h('span.dn-badge', { style: 'margin-left:6px' }, 'Done') : null),
      h('div.sub', null, status)),
      h('div.dn-round-actions', null, buttons, more.options.length > 1 ? more : null));
  };

  const replaySettings = () => {
    const skip = select(['2500', '3000', '3500', '4000', '4500', '5000', '6000'].map((v): [string, string] => [v, `${Number(v) / 1000} seconds`]), props.replay.skipback);
    const showings = select([['1', 'Once'], ['2', 'Twice'], ['3', 'Three times']], props.replay.showings);
    const rate = select([['10', '0.1×'], ['25', '0.25×'], ['50', '0.5×'], ['75', '0.75×'], ['100', 'Full speed']], props.replay.rate);
    void dialog({
      title: 'Replay settings',
      body: [field('Replay the last', skip), field('Show it', showings), field('Speed', rate)],
      ok: { label: 'Save', run: async () => {
        await action('settings.write', { 'replay-skipback': skip.value, 'replay-num-showings': showings.value, 'replay-rate': rate.value });
        props.replay = { skipback: skip.value, showings: showings.value, rate: rate.value };
      } },
    });
  };

  const draw = () => {
    if (!poll) return;
    const p = poll;
    const testing = p['current-heat'].roundid === TEST_ROUNDID && p['current-heat'].now_racing;
    const real = p.rounds.filter((r) => r.roundid !== TEST_ROUNDID);
    clear(roundsBox,
      h('div.dn-page-head', null, h('div.dn-section-label', null, 'Rounds'),
        h('button.dn-btn', { type: 'button', onclick: newRound }, 'New Round')),
      real.length ? h('div.dn-list', null, real.map(roundRow)) : h('div.dn-empty', null, 'No rounds yet: add racers on Check-In.'));
    const replay = p['replay-state'];
    clear(toolsBox,
      h('div.dn-section-label', null, 'Heat tools'),
      testing ? h('div.dn-callout', null, 'The track is in timer test mode: heats here don\'t count.',
        h('div', null, h('button.dn-btn', { type: 'button', onclick: () => run('timer.test', { 'test-mode': 0 }) }, 'Leave Test Mode'))) : null,
      h('div.dn-toolbar', null,
        h('button.dn-btn', { type: 'button', onclick: () => run('result.delete', { roundid: 'current', heat: 'current', keep: 1 },
          'Heat results discarded; the heat can run again',
          { run: () => act('heat.reinstate', { keep_racing: true }), done: 'Heat results put back' }) }, 'Discard Heat Results'),
        p['last-heat'] === 'available' ? h('button.dn-btn', { type: 'button', onclick: () => run('heat.rerun', { heat: 'last' }, 'Last heat set to run again',
          { run: () => action('heat.reinstate'), done: 'Results put back' }) }, 'Rerun Last Heat') : null,
        p['last-heat'] === 'recoverable'
          ? h('button.dn-btn', { type: 'button', onclick: () => run('heat.reinstate', {}, 'Results put back') }, 'Undo Rerun') : null,
        props.hasPlaylist ? h('button.dn-btn', { type: 'button', onclick: () => run('playlist.start', {}, 'Racing order started') }, 'Start Racing Order') : null,
        h('a.dn-btn', { href: 'playlist' }, 'Racing Order'),
        h('a.dn-btn', { href: 'timer-test' }, 'Timer Test')),
      h('div.dn-section-label', { style: 'margin-top:8px' }, 'Instant replay'),
      h('div', { style: 'display:flex;align-items:center;gap:8px;font-size:13px' },
        h(`span.dn-dot.${replay.connected ? 'ok' : 'warn'}`), replay.connected ? 'Replay connected' : 'No replay station'),
      h('div.dn-toolbar', null,
        h('button.dn-btn', { type: 'button', disabled: !replay.connected, onclick: () => run('replay.trigger', {}, 'Replaying') }, 'Replay Now'),
        h('button.dn-btn', { type: 'button', disabled: !replay.connected, onclick: () => run('replay.test', {}, 'Test replay sent') }, 'Test Replay'),
        h('button.dn-btn', { type: 'button', onclick: replaySettings }, 'Replay Settings'),
        h('a.dn-btn', { href: 'replay', target: '_blank' }, 'Open Replay Station')));
  };

  const load = async () => {
    try {
      poll = await query('poll.coordinator') as unknown as Poll;
      draw();
    } catch {
      // The live feed retries
    }
  };
  void load();
  onRaceChange(() => void load(), 400);
  setInterval(() => void load(), 15000);
}
