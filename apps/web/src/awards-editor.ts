// /awards-editor: add, rename, re-categorize, scope and reorder awards.
// Speed awards come from the results; these are the awards the race gives
// out by judging or vote (and any others the pack adds).

import {
  action, byId, clear, confirmDialog, dialog, failed, field, h, input, makeSortable, onRaceChange, query, select,
} from './ui.ts';

interface Award {
  awardid: number; awardname: string; awardtypeid: number; awardtype: string; adhoc: boolean;
  classid: number; rankid: number; racerid: number; firstname: string; lastname: string; carnumber: number | null;
  ballot_depth?: number;
}
interface ClassInfo { classid: number; name: string; subgroups: { rankid: number; name: string }[] }
interface Data { awards: Award[]; 'award-types': { awardtypeid: number; awardtype: string }[]; classes: ClassInfo[] }

const AD_HOC = 6;

export function initAwardsEditorPage(): void {
  const root = byId('dn-awards-editor-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as { supergroup: string; subgroups: boolean };
  let data: Data;

  const scopeName = (a: Pick<Award, 'classid' | 'rankid'>) => {
    if (!a.classid) return props.supergroup;
    const cl = data.classes.find((c) => c.classid === a.classid);
    const sub = a.rankid ? cl?.subgroups.find((s) => s.rankid === a.rankid) : undefined;
    return sub ? `${cl?.name ?? '?'} · ${sub.name}` : cl?.name ?? '?';
  };

  const edit = (award?: Award) => {
    const name = input({ value: award?.awardname ?? '', placeholder: 'e.g. Most Creative' });
    const types = data['award-types'].filter((t) => t.awardtypeid !== AD_HOC || award?.awardtypeid === AD_HOC)
      .map((t): [string, string] => [String(t.awardtypeid), t.awardtype]);
    const type = select(types, String(award?.awardtypeid ?? types[0]?.[0] ?? ''));
    const scopes: [string, string][] = [['0,0', `Whole ${props.supergroup.toLowerCase()}`]];
    for (const cl of data.classes) {
      scopes.push([`${cl.classid},0`, cl.name]);
      if (props.subgroups) for (const s of cl.subgroups) scopes.push([`${cl.classid},${s.rankid}`, `  ${cl.name} · ${s.name}`]);
    }
    const scope = select(scopes, award ? `${award.classid},${award.rankid}` : '0,0');
    void dialog({
      title: award ? 'Edit award' : 'New award',
      body: [field('Name', name), field('Category', type), field('Who can win it', scope)],
      ok: {
        label: award ? 'Save' : 'Add Award',
        run: async () => {
          if (!name.value.trim()) throw new Error('Give the award a name.');
          data = await action('award.edit', {
            awardid: award ? award.awardid : 'new', name: name.value.trim(), awardtypeid: Number(type.value),
            class_and_rank: scope.value,
          }) as unknown as Data;
          draw();
        },
      },
    });
  };

  const remove = async (award: Award) => {
    if (!await confirmDialog('Delete award?', `Delete “${award.awardname}”? Anyone who won it loses it.`, 'Delete', true)) return;
    try {
      data = await action('award.delete', { awardid: award.awardid }) as unknown as Data;
      draw();
    } catch (err) {
      failed(err);
    }
  };

  const draw = () => {
    const list = h('div.dn-list');
    for (const a of data.awards) {
      const winner = a.racerid ? `${a.firstname} ${a.lastname}`.trim() + (a.carnumber ? ` (car ${a.carnumber})` : '') : '';
      list.appendChild(h('div.dn-list-item', { 'data-sort-id': a.awardid },
        h('span.dn-drag', { title: 'Drag to reorder' }, '⠿'),
        h('div.grow', null,
          h('div', null, h('strong', null, a.awardname)),
          h('div.sub', null, [a.awardtype, scopeName(a), a.ballot_depth ? 'on the ballot' : '', winner ? `won by ${winner}` : '']
            .filter(Boolean).join(' · '))),
        h('button.dn-icon-btn', { type: 'button', onclick: () => edit(a) }, 'Edit'),
        h('button.dn-icon-btn', { type: 'button', 'aria-label': `Delete ${a.awardname}`, onclick: () => remove(a) }, '✕')));
    }
    makeSortable(list, async (items) => {
      const values: Record<string, number> = {};
      items.forEach((el, i) => { values[`awardid_${i + 1}`] = Number(el.dataset.sortId); });
      try {
        data = await action('award.order', values) as unknown as Data;
        draw();
      } catch (err) {
        failed(err);
      }
    });
    clear(root,
      h('div.dn-toolbar', null,
        h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: () => edit() }, 'New Award'),
        h('a.dn-btn', { href: 'judging' }, 'Judging'),
        h('a.dn-btn', { href: 'awards' }, 'Present Awards')),
      h('div.dn-card', { style: 'padding:0' },
        data.awards.length
          ? [h('p.dn-kiosk-hint', { style: 'padding:12px 12px 0' }, 'Drag awards to set the order they are presented in.'), list]
          : h('div.dn-empty', null, 'No awards yet. Speed awards come from the results; add design and other awards here.')));
  };

  const load = async () => {
    data = await query('award.list') as unknown as Data;
    draw();
  };
  load().catch(failed);
  onRaceChange((name) => { if (name.startsWith('award') || name.startsWith('class') || name.startsWith('rank')) void load(); });
}
