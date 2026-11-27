// /racing-groups: how racers are grouped for racing (each den its own group,
// one big group, or custom groups), the dens, groups, subgroups and
// aggregate groups themselves, the labels, and how many speed trophies each
// level gets.

import { act } from './calls.ts';
import {
  action, byId, checkbox, clear, confirmDialog, dialog, failed, field, h, input, makeSortable, onRaceChange, query,
  select,
} from './ui.ts';
import type { KnownAction } from './ui.ts';

interface Sub { rankid: number; name: string; count: number; ntrophies: number }
interface Group {
  classid: number; name: string; count: number; nrounds: number; ntrophies: number; subgroups: Sub[];
  constituents?: { classid: number; name: string }[]; 'constituent-ranks'?: { rankid: number; name: string }[];
}
interface Partition { partitionid: number; name: string; count: number; classids: number[]; rankids: number[] }
interface Data {
  classes: Group[];
  partitions: Partition[];
  'use-subgroups': boolean;
  'group-formation-rule': 'by-partition' | 'one-group' | 'custom';
  labels: Record<'supergroup' | 'partition' | 'group' | 'subgroup', [string, string]>;
  'full-field-calc': number;
}
interface Props { nPack: string; nDen: string; nRank: string }

const TROPHY_CHOICES: [string, string][] = [['-1', 'Default'], ...Array.from({ length: 11 }, (_, i): [string, string] => [String(i), String(i)])];

export function initRacingGroupsPage(): void {
  const root = byId('dn-racing-groups-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as Props;
  let data: Data;
  let nPack = Number(props.nPack);

  const run = async (name: KnownAction, values: Parameters<typeof action>[1]) => {
    try {
      await action(name, values);
    } catch (err) {
      failed(err);
    }
    await load();
  };
  const isAggregate = (g: Group) => (g.constituents?.length ?? 0) > 0;
  const lc = (s: string) => s.toLowerCase();
  /** Aggregates a group or subgroup is part of. */
  const constituentOf = (match: (agg: Group) => boolean) =>
    data.classes.filter((agg) => isAggregate(agg) && match(agg)).map((agg) => agg.name).join(', ');

  const editGroup = (g: Group) => {
    const name = input({ value: g.name });
    const trophies = select(TROPHY_CHOICES, String(g.ntrophies < 0 ? -1 : g.ntrophies));
    const owner = constituentOf((agg) => (agg.constituents ?? []).some((c) => c.classid === g.classid));
    const canDelete = g.count === 0 && g.nrounds === 0 && !owner
      && (data['group-formation-rule'] !== 'one-group' || isAggregate(g));
    const groupLabel = isAggregate(g) ? 'aggregate group' : lc(data.labels.group[0]);
    void dialog({
      title: `Edit ${groupLabel}`,
      body: [
        field('Name', name),
        field('Speed trophies', trophies, 'Default uses the number set for every group.'),
        g.count === 0 && g.nrounds ? h('p', null, `${g.nrounds} completed round(s) exist for this group.`) : null,
        owner ? h('p', null, `Part of ${owner}.`) : null,
        canDelete ? h('button.dn-btn.dn-btn-danger', { type: 'button', onclick: async (ev: Event) => {
          (ev.target as HTMLElement).closest('dialog')?.close();
          if (await confirmDialog(`Delete ${groupLabel}?`, `Delete “${g.name}”?`, 'Delete', true)) await run('class.delete', { classid: g.classid });
        } }, `Delete ${groupLabel}`) : null,
      ],
      ok: { label: 'Save', run: async () => {
        await act('class.edit', { classid: g.classid, name: name.value, ntrophies: Number(trophies.value) });
        await load();
      } },
    });
  };

  const editSub = (g: Group, s: Sub) => {
    const name = input({ value: s.name });
    const trophies = select(TROPHY_CHOICES, String(s.ntrophies < 0 ? -1 : s.ntrophies));
    const owner = constituentOf((agg) => (agg['constituent-ranks'] ?? []).some((r) => r.rankid === s.rankid));
    const canDelete = g.subgroups.length > 1 && s.count === 0 && !owner;
    const label = lc(data.labels.subgroup[0]);
    void dialog({
      title: `Edit ${label}`,
      body: [
        field('Name', name),
        field('Speed trophies', trophies),
        owner ? h('p', null, `Part of ${owner}.`) : null,
        canDelete ? h('button.dn-btn.dn-btn-danger', { type: 'button', onclick: async (ev: Event) => {
          (ev.target as HTMLElement).closest('dialog')?.close();
          if (await confirmDialog(`Delete ${label}?`, `Delete “${s.name}”?`, 'Delete', true)) await run('rank.delete', { rankid: s.rankid });
        } }, `Delete ${label}`) : null,
      ],
      ok: { label: 'Save', run: async () => {
        await act('rank.edit', { rankid: s.rankid, name: name.value, ntrophies: Number(trophies.value) });
        await load();
      } },
    });
  };

  const addGroup = (aggregate: boolean) => {
    const name = input({ placeholder: aggregate ? 'e.g. Pack Finals' : '' });
    const trophies = select(TROPHY_CHOICES, '-1');
    const byRank = checkbox(`Combine ${lc(data.labels.subgroup[1])} instead of ${lc(data.labels.group[1])}`, false);
    const groups = data.classes.filter((g) => !isAggregate(g) || aggregate);
    const groupBoxes = groups.map((g) => ({ id: g.classid, ...checkbox(g.name, false) }));
    const subBoxes = data.classes.filter((g) => !isAggregate(g)).flatMap((g) =>
      g.subgroups.map((s) => ({ id: s.rankid, ...checkbox(`${g.name} · ${s.name}`, false) })));
    const groupList = h('div.dn-kiosk-groups', null, groupBoxes.map((b) => b.label));
    const subList = h('div.dn-kiosk-groups', null, subBoxes.map((b) => b.label));
    const showLists = () => {
      groupList.hidden = byRank.box.checked;
      subList.hidden = !byRank.box.checked;
    };
    byRank.box.addEventListener('change', showLists);
    showLists();
    void dialog({
      title: aggregate ? 'New aggregate group' : `New ${lc(data.labels.group[0])}`,
      wide: aggregate,
      body: [
        aggregate ? h('p', null, 'An aggregate group ranks racers from several groups together, for results and for racing a final round.') : null,
        field('Name', name),
        field('Speed trophies', trophies),
        aggregate && data['use-subgroups'] ? byRank.label : null,
        aggregate ? field('Made up of', h('div', null, groupList, subList)) : null,
      ],
      ok: { label: 'Add', run: async () => {
        const values: Record<string, string | number> = { name: name.value, ntrophies: Number(trophies.value) };
        if (aggregate) {
          const chosen = byRank.box.checked ? subBoxes.filter((b) => b.box.checked) : groupBoxes.filter((b) => b.box.checked);
          if (chosen.length < 2) throw new Error('Choose at least two to combine.');
          for (const b of chosen) values[byRank.box.checked ? `rankid_${b.id}` : `constituent_${b.id}`] = 'on';
        }
        await action('class.add', values);
        await load();
      } },
    });
  };

  const partitionDialog = (p?: Partition) => {
    const label = data.labels.partition[0];
    const name = input({ value: p?.name ?? '' });
    void dialog({
      title: p ? `Rename ${lc(label)}` : `New ${lc(label)}`,
      body: [field('Name', name),
        p && p.count === 0 ? h('button.dn-btn.dn-btn-danger', { type: 'button', onclick: async (ev: Event) => {
          (ev.target as HTMLElement).closest('dialog')?.close();
          if (await confirmDialog(`Delete ${lc(label)}?`, `Delete “${p.name}”?`, 'Delete', true)) await run('partition.delete', { partitionid: p.partitionid });
        } }, `Delete ${lc(label)}`) : null],
      ok: { label: p ? 'Save' : 'Add', run: async () => {
        if (!name.value.trim()) throw new Error('Give it a name.');
        await action(p ? 'partition.edit' : 'partition.add', p ? { partitionid: p.partitionid, name: name.value.trim() } : { name: name.value.trim() });
        await load();
      } },
    });
  };

  const rulesCard = () => {
    const rule = data['group-formation-rule'];
    const radio = (value: string, text: string) => h('label.dn-check', null,
      h('input', { type: 'radio', name: 'dn-rule', value, checked: rule === value,
        onchange: () => run('partition.apply-rule', { rule: value }) }), h('span', null, text));
    const subgroups = checkbox('Use subgroups (rank racers within each group, too)', data['use-subgroups'], {
      onchange: (ev: Event) => run('settings.write', { 'do-use-subgroups': (ev.target as HTMLInputElement).checked ? 1 : 0, 'do-use-subgroups-checkbox': 1 }),
    });
    const labelInput = (key: string, value: string) => input({ value, onchange: (ev: Event) =>
      run('settings.write', { [key]: (ev.target as HTMLInputElement).value.trim() }) });
    return h('div.dn-card.dn-stack', null,
      h('h2.dn-section-title', null, 'How racers are grouped'),
      h('div.dn-stack', { style: 'gap:8px' },
        radio('by-partition', `Race each ${lc(data.labels.partition[0])} as its own group`),
        radio('one-group', 'Race everyone as one big group'),
        radio('custom', 'Custom racing groups')),
      subgroups.label,
      h('div.dn-form-row', null,
        field('The whole roster is a', labelInput('supergroup-label', data.labels.supergroup[0])),
        field('Each part of it is a', labelInput('partition-label', data.labels.partition[0]))));
  };

  const trophiesCard = () => {
    const num = (key: string, value: string, after?: (v: number) => void) => input({ type: 'number', min: 0, max: 20, value,
      onchange: async (ev: Event) => {
        const v = Number((ev.target as HTMLInputElement).value);
        await run('settings.write', { [key]: v });
        after?.(v);
      } });
    const calc = data['full-field-calc'];
    const aggregates = data.classes.filter(isAggregate);
    const calcChoices: [string, string][] = [['0', 'Calculate normally'],
      ...(nPack > 0 ? [] : [['-1', "Don't calculate"] as [string, string]]),
      ...aggregates.map((a): [string, string] => [String(a.classid), `Use the standings of ${a.name}`])];
    return h('div.dn-card.dn-stack', null,
      h('h2.dn-section-title', null, 'Speed trophies'),
      h('div.dn-form-row', null,
        field(`For the whole ${lc(data.labels.supergroup[0])}`, num('n-pack-trophies', String(nPack), async (v) => {
          nPack = v;
          if (v > 0 && calc === -1) await run('award.calc-rule', { 'full-field-calc': 0 });
          else draw();
        })),
        field(`Per ${lc(data.labels.group[0])}`, num('n-den-trophies', props.nDen, (v) => { props.nDen = String(v); })),
        field(`Per ${lc(data.labels.subgroup[0])}`, num('n-rank-trophies', props.nRank, (v) => { props.nRank = String(v); }))),
      field(`${data.labels.supergroup[0]} standings`, select(calcChoices, String(calc), {
        onchange: (ev: Event) => run('award.calc-rule', { 'full-field-calc': Number((ev.target as HTMLSelectElement).value) }),
      }), nPack > 0 ? `Needed for the ${lc(data.labels.supergroup[0])} trophies.` : undefined));
  };

  const partitionsCard = () => {
    const label = data.labels.partition;
    const list = h('div.dn-list');
    for (const p of data.partitions.filter((x) => x.partitionid > 0)) {
      list.appendChild(h('div.dn-list-item', { 'data-sort-id': p.partitionid },
        h('span.dn-drag', null, '⠿'),
        h('div.grow', null, p.name, ' ', h('span.sub', null, `(${p.count})`)),
        h('button.dn-icon-btn', { type: 'button', onclick: () => partitionDialog(p) }, 'Edit')));
    }
    makeSortable(list, (items) => {
      const values: Record<string, number> = {};
      items.forEach((el, i) => { values[`partitionid_${i + 1}`] = Number(el.dataset.sortId); });
      void run('partition.order', values);
    });
    return h('div.dn-card.dn-stack', null,
      h('div.dn-page-head', null, h('h2.dn-section-title', null, label[1]),
        h('button.dn-btn', { type: 'button', onclick: () => partitionDialog() }, `Add ${label[0]}`)),
      h('p.dn-kiosk-hint', null, `Racers sign up in a ${lc(label[0])}. Drag to change their order.`),
      list);
  };

  const groupsCard = () => {
    const rule = data['group-formation-rule'];
    const groups = data.classes.filter((g) => !isAggregate(g));
    const list = h('div.dn-list');
    for (const g of groups) {
      const subs = rule === 'by-partition' ? null : h('div.dn-list.dn-subgroups', null, g.subgroups.map((s) =>
        h('div.dn-list-item', { 'data-sort-id': s.rankid },
          h('span.dn-drag', null, '⠿'),
          h('div.grow', null, s.name, ' ', h('span.sub', null, `${lc(data.labels.subgroup[0])} (${s.count})`)),
          rule === 'custom' ? select([['', 'Move to…'], ...groups.filter((o) => o.classid !== g.classid)
            .map((o): [string, string] => [String(o.classid), o.name]), ['-1', 'A new group']], '', {
            style: 'width:auto',
            onchange: (ev: Event) => run('rank.move', { rankid: s.rankid, classid: Number((ev.target as HTMLSelectElement).value) }),
          }) : null,
          h('button.dn-icon-btn', { type: 'button', onclick: () => editSub(g, s) }, 'Edit'))));
      if (subs) {
        makeSortable(subs, (items) => {
          const values: Record<string, number> = {};
          items.forEach((el, i) => { values[`rankid_${i + 1}`] = Number(el.dataset.sortId); });
          void run('rank.order', values);
        });
      }
      list.appendChild(h('div', { 'data-sort-id': g.classid, class: 'dn-group-block' },
        h('div.dn-list-item', null,
          h('span.dn-drag', null, '⠿'),
          h('div.grow', null, h('strong', null, g.name), ' ',
            h('span.sub', null, `${g.count} racer${g.count === 1 ? '' : 's'}${g.ntrophies >= 0 ? ` · ${g.ntrophies} trophies` : ''}`)),
          h('button.dn-icon-btn', { type: 'button', onclick: () => editGroup(g) }, 'Edit')),
        subs));
    }
    makeSortable(list, (items) => {
      const values: Record<string, number> = {};
      const order = [...items.map((el) => Number(el.dataset.sortId)), ...data.classes.filter(isAggregate).map((a) => a.classid)];
      order.forEach((id, i) => { values[`classid_${i + 1}`] = id; });
      void run('class.order', values);
    });
    return h('div.dn-card.dn-stack', null,
      h('div.dn-page-head', null, h('h2.dn-section-title', null, 'Racing groups'),
        rule === 'custom' ? h('button.dn-btn', { type: 'button', onclick: () => addGroup(false) }, 'Add Group') : null),
      h('p.dn-kiosk-hint', null, rule === 'by-partition' ? 'Drag groups to set their racing order.'
        : rule === 'custom' ? 'Drag groups and subgroups to reorder; move a subgroup to another group with its menu.'
          : 'Drag subgroups to reorder.'),
      list);
  };

  const aggregatesCard = () => {
    const aggregates = data.classes.filter(isAggregate);
    const list = h('div.dn-list');
    for (const a of aggregates) {
      const parts = (a['constituent-ranks']?.length ? a['constituent-ranks'] : a.constituents ?? []).map((c) => c.name);
      list.appendChild(h('div.dn-list-item', { 'data-sort-id': a.classid },
        h('span.dn-drag', null, '⠿'),
        h('div.grow', null, h('strong', null, a.name), h('div.sub', null, `Combines ${parts.join(', ')}`)),
        h('button.dn-icon-btn', { type: 'button', onclick: () => editGroup(a) }, 'Edit')));
    }
    makeSortable(list, (items) => {
      const values: Record<string, number> = {};
      const order = [...data.classes.filter((g) => !isAggregate(g)).map((g) => g.classid), ...items.map((el) => Number(el.dataset.sortId))];
      order.forEach((id, i) => { values[`classid_${i + 1}`] = id; });
      void run('class.order', values);
    });
    return h('div.dn-card.dn-stack', null,
      h('div.dn-page-head', null, h('h2.dn-section-title', null, 'Aggregate groups'),
        h('button.dn-btn', { type: 'button', onclick: () => addGroup(true) }, 'Add Aggregate')),
      aggregates.length ? list : h('p.dn-kiosk-hint', null, 'None. An aggregate ranks several groups together, e.g. for a final round.'));
  };

  const draw = () => {
    clear(root,
      h('div.dn-coord-grid', null, rulesCard(), trophiesCard()),
      h('div.dn-coord-grid', null, groupsCard(), h('div.dn-stack', null, partitionsCard(), aggregatesCard())));
  };

  const load = async () => {
    data = await query('poll', { values: 'classes,partitions,race-structure' }) as unknown as Data;
    draw();
  };
  load().catch(failed);
  onRaceChange((name) => {
    if (/^(class|rank|partition|racer|settings|award\.calc)/.test(name)) void load();
  });
}
