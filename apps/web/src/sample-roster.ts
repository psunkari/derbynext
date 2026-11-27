// /sample-roster: make up a roster of pretend racers (with pictures), to
// practice or demonstrate without a real roster.

import { act } from './calls.ts';
import { action, byId, checkbox, clear, field, h, input } from './ui.ts';

export function initSampleRosterPage(): void {
  const root = byId('dn-sample-roster-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as { groups: string; racers: number };
  const groups = input({ type: 'number', min: 1, max: 10, value: 6 });
  const perGroup = input({ type: 'number', min: 2, max: 20, value: 5 });
  const passed = checkbox('They have passed inspection', true);
  const go = h('button.dn-btn.dn-btn-primary', { type: 'button' }, 'Make Racers');
  const error = h('p.dn-dialog-error', { hidden: true });
  go.addEventListener('click', async () => {
    go.disabled = true;
    error.hidden = true;
    try {
      await act('racer.fake', { ngroups: Number(groups.value), racers_per_group: Number(perGroup.value),
        check_in: passed.box.checked ? 1 : 0 });
      location.href = 'checkin';
    } catch (err) {
      error.textContent = (err as Error).message;
      error.hidden = false;
      go.disabled = false;
    }
  });
  clear(root, h('div.dn-card.dn-stack', { style: 'max-width:560px' },
    props.racers > 0 ? h('div.dn-callout', null, `The race already has ${props.racers} racers; the pretend ones are added to them.`) : null,
    h('div.dn-form-row', null, field(`How many ${props.groups.toLowerCase()}`, groups), field('Racers in each (about)', perGroup)),
    passed.label, error,
    h('div.dn-toolbar', null, go),
    h('p.dn-kiosk-hint', null, 'Remove them later from Set-Up (Delete racers). Some pictures are from Vecteezy (vecteezy.com).')));
}
