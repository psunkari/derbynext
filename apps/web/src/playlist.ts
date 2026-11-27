// /playlist: line up rounds to race, reorder them, and choose what happens
// after each (stop, start the next round, or switch kiosks to a scene).

import {
  action, byId, checkbox, clear, confirmDialog, dialog, failed, field, getJson, h, input, makeSortable,
  onRaceChange, select, toast,
} from './ui.ts';

interface Round { roundid: number; round: number; classid: number; roundname: string; heats_scheduled: number; heats_run: number }
interface Entry {
  queueid: number; classid: number; round: number; roundname: string; bucket_limit: number; bucketed: number;
  n_times_per_lane: number; sceneid_at_finish: number; continue_racing: number;
}
interface Data {
  available: boolean;
  useSubgroups: boolean;
  groupLabel: string;
  subgroupLabel: string;
  racingScene: number;
  scenes: { sceneid: number; name: string }[];
  current: { classid: number; round: number } | null;
  classes: { classid: number; name: string; aggregate: boolean }[];
  rounds: Round[];
  queue: Entry[];
}

const STOP = '0';
const NEXT_ROUND = '-1';

export function initPlaylistPage(): void {
  const root = byId('dn-playlist-root');
  if (!root) return;
  let data: Data;

  const findRound = (classid: number, round: number) =>
    data.rounds.find((r) => r.classid === classid && r.round === round) ?? null;
  const status = (r: Round | null) => {
    if (r && data.current && data.current.classid === r.classid && data.current.round === r.round) return ['Racing now', 'ok'];
    if (!r || r.heats_scheduled === 0) return null;
    if (r.heats_run >= r.heats_scheduled) return ['Finished', ''];
    if (r.heats_run > 0) return [`${r.heats_run} of ${r.heats_scheduled} heats run`, 'warn'];
    return [`${r.heats_scheduled} heats scheduled`, ''];
  };
  const badge = (r: Round | null) => {
    const s = status(r);
    return s ? h(`span.dn-badge${s[1] ? `.${s[1]}` : ''}`, null, s[0]) : null;
  };
  const afterOptions = (): [string, string][] => [
    [STOP, 'Stop racing'], [NEXT_ROUND, 'Start the next round'],
    ...data.scenes.map((s): [string, string] => [String(s.sceneid), `Show the ${s.name} scene`]),
  ];
  const afterValue = (e: Pick<Entry, 'sceneid_at_finish' | 'continue_racing'>) =>
    e.sceneid_at_finish > 0 ? String(e.sceneid_at_finish) : Number(e.continue_racing) ? NEXT_ROUND : STOP;
  const afterText = (e: Entry) => afterOptions().find(([v]) => v === afterValue(e))?.[1] ?? '';
  const bucketLabel = (classid: number, round: number): string | null => {
    const cl = data.classes.find((c) => c.classid === classid);
    if (cl?.aggregate || round === 1 && !findRound(classid, round)) return `each ${data.groupLabel.toLowerCase()}`;
    return data.useSubgroups ? `each ${data.subgroupLabel.toLowerCase()}` : null;
  };
  const summary = (e: Entry) => {
    const parts: string[] = [];
    if (!findRound(e.classid, e.round)) {
      const from = Number(e.bucketed) ? bucketLabel(e.classid, e.round) : null;
      parts.push(`Top ${e.bucket_limit}${from ? ` from ${from}` : ''}`);
    }
    parts.push(`${e.n_times_per_lane} run${e.n_times_per_lane === 1 ? '' : 's'} per lane`);
    parts.push(`then ${afterText(e).replace(/^./, (c) => c.toLowerCase())}`);
    return parts.join(' · ');
  };

  /** The form for a playlist entry's settings. */
  const entryForm = (classid: number, round: number, entry?: Entry) => {
    const exists = Boolean(findRound(classid, round));
    const top = input({ type: 'number', min: 1, value: entry?.bucket_limit ?? 3 });
    const from = bucketLabel(classid, round);
    const bucketed = checkbox(`Take the top racers from ${from ?? ''} separately`, Boolean(Number(entry?.bucketed ?? 0)));
    const reps = select([1, 2, 3, 4, 5, 6].map((n): [string, string] => [String(n), String(n)]), String(entry?.n_times_per_lane ?? 1));
    const after = select(afterOptions(), entry ? afterValue(entry) : NEXT_ROUND);
    const body = h('div.dn-stack', null,
      exists ? null : field('Racers in the round', top, 'The fastest this many racers from the earlier rounds.'),
      exists || !from ? null : bucketed.label,
      field('Runs per lane', reps),
      field('When the round is done', after));
    const values = () => ({
      top: Number(top.value) || 0,
      bucketed: !exists && from ? bucketed.box.checked : false,
      n_times_per_lane: Number(reps.value),
      sceneid_at_finish: Number(after.value),
      continue_racing: after.value === STOP ? 0 : 1,
    });
    return { body, values };
  };

  const add = (classid: number, round: number, name: string) => {
    const form = entryForm(classid, round);
    void dialog({
      title: `Add ${name}`,
      body: form.body,
      ok: {
        label: 'Add to Racing Order',
        run: async () => {
          const v = form.values();
          await action('playlist.add', { classid, round, top: v.top, bucketed: v.bucketed ? 1 : 0,
            n_times_per_lane: v.n_times_per_lane, continue_racing: v.continue_racing, sceneid_at_finish: v.sceneid_at_finish });
          await load();
        },
      },
    });
  };

  const edit = (entry: Entry) => {
    const form = entryForm(entry.classid, entry.round, entry);
    void dialog({
      title: entry.roundname,
      body: form.body,
      ok: {
        label: 'Save',
        run: async () => {
          const v = form.values();
          await action('playlist.edit', { queueid: entry.queueid, top: v.top, bucketed: v.bucketed ? 1 : 0,
            n_times_per_lane: v.n_times_per_lane, sceneid_at_finish: v.sceneid_at_finish, continue_racing: v.continue_racing });
          await load();
        },
      },
    });
  };

  const remove = async (entry: Entry) => {
    if (!await confirmDialog('Remove from the racing order?', `Take ${entry.roundname} off the playlist? Its heats and results stay.`, 'Remove', true)) return;
    try {
      await action('playlist.delete', { queueid: entry.queueid });
      await load();
    } catch (err) {
      failed(err);
    }
  };

  /** Rounds that can be added: existing rounds not on the playlist, and each group's next new round. */
  const offered = () => {
    const perClass = new Map(data.classes.map((c) => [c.classid, { highest: 0, offerAdditional: true }]));
    let highest = 0;
    for (const r of [...data.queue, ...data.rounds]) {
      highest = Math.max(highest, r.round);
      const pc = perClass.get(r.classid);
      if (pc) pc.highest = Math.max(pc.highest, r.round);
    }
    const out: { classid: number; round: number; name: string; existing: Round | null; firstOfRound: boolean }[] = [];
    for (let r = 1; r <= highest + 1; ++r) {
      let first = r > 1;
      for (const cl of data.classes) {
        if (data.queue.some((q) => q.classid === cl.classid && q.round === r)) continue;
        const pc = perClass.get(cl.classid)!;
        const existing = findRound(cl.classid, r);
        if (existing && existing.heats_run < existing.heats_scheduled) pc.offerAdditional = false;
        if (existing || (pc.offerAdditional && pc.highest === r - 1)) {
          const name = existing ? existing.roundname : data.classes.length > 1 ? `${cl.name}, Round ${r}` : `Round ${r}`;
          out.push({ classid: cl.classid, round: r, name, existing, firstOfRound: first });
          first = false;
        }
      }
    }
    return out;
  };

  const draw = () => {
    if (!data.available) {
      clear(root, h('div.dn-card.dn-empty', null, 'This race has no racing order yet. Open Screens once to add it.'));
      return;
    }
    const scene = select([['-1', '(None)'], ...data.scenes.map((s): [string, string] => [String(s.sceneid), s.name])],
      String(data.racingScene), {
        onchange: async (ev: Event) => {
          const value = (ev.target as HTMLSelectElement).value;
          try {
            await action('settings.write', { racing_scene: value });
            data.racingScene = Number(value);
            draw();
          } catch (err) {
            failed(err);
          }
        },
      });
    const list = h('div.dn-list');
    for (const entry of data.queue) {
      list.appendChild(h('div.dn-list-item', { 'data-sort-id': entry.queueid },
        h('span.dn-drag', { title: 'Drag to reorder' }, '⠿'),
        h('div.grow', null, h('div', null, h('strong', null, entry.roundname), ' ', badge(findRound(entry.classid, entry.round))),
          h('div.sub', null, summary(entry))),
        h('button.dn-icon-btn', { type: 'button', onclick: () => edit(entry) }, 'Edit'),
        h('button.dn-icon-btn', { type: 'button', 'aria-label': 'Remove', onclick: () => remove(entry) }, '✕')));
    }
    makeSortable(list, async (items) => {
      const values: Record<string, number> = {};
      items.forEach((el, i) => { values[`queueid_${i + 1}`] = Number(el.dataset.sortId); });
      try {
        await action('playlist.order', values);
        await load();
      } catch (err) {
        failed(err);
      }
    });
    const available = offered();
    clear(root,
      h('div.dn-card', null, h('div.dn-form-row', null,
        field('Racing scene', scene, 'Screens switch to this scene when racing starts.'))),
      data.racingScene < 0 && data.queue.length && data.scenes.length
        ? h('div.dn-callout', null, 'With a racing order it usually helps to choose a racing scene, so screens show racing while heats run.')
        : null,
      h('div.dn-coord-grid', null,
        h('div.dn-card', null,
          h('h2.dn-section-title', null, 'Racing order'),
          data.queue.length
            ? [h('p.dn-kiosk-hint', null, 'Drag rounds to change the order.'), list]
            : h('div.dn-empty', null, 'Nothing lined up yet. Add rounds from the list.')),
        h('div.dn-card', null,
          h('h2.dn-section-title', null, 'Add a round'),
          available.length
            ? h('div.dn-list', null, available.map((r) => [
              r.firstOfRound ? h('div.dn-section-label', null, `Round ${r.round}`) : null,
              h('div.dn-list-item', null,
                h('div.grow', null, h('div', null, r.name, ' ', badge(r.existing)),
                  h('div.sub', null, r.existing ? 'Existing round' : 'New round from the fastest racers')),
                h('button.dn-btn', { type: 'button', onclick: () => add(r.classid, r.round, r.name) }, 'Add')),
            ]))
            : h('div.dn-empty', null, 'There are no rounds to add.'))));
  };

  const load = async () => {
    data = await getJson<Data>('api/playlist');
    draw();
  };

  load().catch(failed);
  onRaceChange((name) => {
    if (name.startsWith('playlist') || name.startsWith('heat') || name === 'timer-message' || name.startsWith('schedule')
      || name.startsWith('roster') || name.startsWith('scene')) {
      load().catch(() => toast('Lost touch with the server', 'warn'));
    }
  });
}
