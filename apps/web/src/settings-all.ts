// The Settings page's race settings: the track, names and car numbers,
// awards, scoring and scheduling, photos and video. Each change is saved as
// it's made.

import { action, byId, checkbox, clear, dialog, failed, field, getJson, h, input, select, toast } from './ui.ts';

interface AllSettings {
  values: Record<string, string>;
  imageSets: string[] | null;
  locked: boolean;
  hosted?: boolean;
  schedulesExist: boolean;
  labels: { partition: string; supergroup: string; group: string };
  folders: Record<'photo-dir' | 'car-photo-dir' | 'video-dir', { path: string; trouble: string | null }>;
}

const COLORS = ['none', 'blue', 'green', 'orange', 'pink', 'purple', 'red', 'yellow'];

export function initAllSettings(): void {
  const root = byId('dn-settings-more');
  if (!root) return;
  let data: AllSettings;
  const v = (key: string, fallback = '') => data.values[key] ?? fallback;
  const on = (key: string, fallback = false) => {
    const x = data.values[key];
    return x === undefined ? fallback : x !== '' && x !== '0' && x !== 'false';
  };

  const save = async (values: Record<string, string | number | undefined>, quiet = false) => {
    try {
      await action('settings.write', values);
      for (const [k, val] of Object.entries(values)) if (val !== undefined) data.values[k] = String(val);
      if (!quiet) toast('Saved');
    } catch (err) {
      failed(err);
      await load();
    }
  };
  /** A checkbox that saves itself (settings.write wants "<name>-checkbox" with it). */
  const toggle = (label: string, name: string, key = name, fallback = false) => checkbox(label, on(key, fallback), {
    onchange: (ev: Event) => void save({ [`${name}-checkbox`]: 1, [name]: (ev.target as HTMLInputElement).checked ? 1 : undefined }),
  }).label;
  const text = (name: string, key = name, attrs: Record<string, string | number> = {}) => input({ value: v(key), ...attrs,
    onchange: (ev: Event) => void save({ [name]: (ev.target as HTMLInputElement).value.trim() }) });
  const choice = (name: string, options: [string, string][], key = name, fallback = '') => select(options, v(key, fallback), {
    onchange: (ev: Event) => void save({ [name]: (ev.target as HTMLSelectElement).value }) });

  const laneColors = () => {
    const lanes = Number(v('lane_count', '0')) || 0;
    const current = v('lane-colors').split(',');
    const pickers = Array.from({ length: lanes }, (_, i) => select(COLORS.map((c): [string, string] => [c, c]), current[i] || 'none'));
    void dialog({
      title: 'Lane colors',
      body: [h('p', null, 'Some tracks mark lanes by color instead of number.'),
        lanes ? h('div.dn-form-row', null, pickers.map((p, i) => field(`Lane ${i + 1}`, p))) : h('p', null, 'Set the number of lanes first.')],
      ok: { label: 'Save', run: () => save({ 'lane-colors': pickers.every((p) => p.value === 'none') ? '' : pickers.map((p) => p.value).join(',') }) },
    });
  };

  const trackCard = () => {
    const lanes = Number(v('lane_count', '0')) || 0;
    const mask = Number(v('unused-lane-mask', '0')) || 0;
    const laneBoxes = h('div.dn-kiosk-groups', null, Array.from({ length: lanes }, (_, i) => checkbox(`Lane ${i + 1}`, (mask & (1 << i)) === 0, {
      disabled: data.schedulesExist,
      onchange: (ev: Event) => {
        const used = (ev.target as HTMLInputElement).checked;
        const m = Number(v('unused-lane-mask', '0')) || 0;
        void save({ 'unused-lane-mask': used ? m & ~(1 << i) : m | (1 << i) });
      },
    }).label));
    const linger = input({ type: 'number', min: 0, step: 0.5, value: (Number(v('now-racing-linger-ms', '10000')) / 1000).toFixed(1),
      onchange: (ev: Event) => void save({ 'now-racing-linger-ms': Math.round(Number((ev.target as HTMLInputElement).value) * 1000) }) });
    return h('div.dn-card.dn-stack', null,
      h('h2.dn-section-title', null, 'Track'),
      data.schedulesExist ? h('div.dn-callout', null, 'Heats are scheduled, so the lanes can\'t change until unraced schedules are removed.') : null,
      h('div.dn-form-row', null,
        field('Lanes on the track', text('n-lanes', 'lane_count', { type: 'number', min: 1, max: 20, ...(data.schedulesExist ? { disabled: 'disabled' } : {}) })),
        field('Track length (feet)', text('track-length', 'track-length', { type: 'number', min: 1, step: 0.1 }))),
      lanes ? field('Lanes to race in', laneBoxes, 'Uncheck a lane that is broken or not used.') : null,
      toggle('Lanes are numbered in reverse', 'reverse-lanes'),
      h('div', null, h('button.dn-btn', { type: 'button', onclick: laneColors }, 'Lane Colors…')),
      h('div.dn-form-row', null,
        field('Times shown to', choice('finish-formatting', [['%5.3f', 'Thousandths (0.001)'], ['%6.4f', 'Ten-thousandths (0.0001)']], 'finish-formatting', '%5.3f')),
        field('Keep the last heat on Now Racing for (seconds)', linger)),
      toggle('Warn when no timer is connected (turn off if entering times by hand)', 'warn-no-timer', 'warn-no-timer', true),
      h('p.dn-kiosk-hint', null, 'Connect a USB, browser, or simulated timer on ', h('a', { href: 'timer-test' }, 'Timer'), '.'));
  };

  const namesCard = () => {
    const [mult, smallest] = v('car-numbering', '100+101').split('+');
    const start = select([['101', '101'], ['1', '1']], smallest === '1' ? '1' : '101');
    const byPart = checkbox(`The hundreds go up for each ${data.labels.partition.toLowerCase()}`, Number(mult) !== 0);
    const numbering = () => void save({ 'car-numbering': `${byPart.box.checked ? 100 : 0}+${start.value}` });
    start.addEventListener('change', numbering);
    byPart.box.addEventListener('change', numbering);
    return h('div.dn-card.dn-stack', null,
      h('h2.dn-section-title', null, 'Names & car numbers'),
      field('Show racers as', choice('name-style', [['0', 'First and last name'], ['1', 'First name and last initial']], 'name-style', '0')),
      field('New car numbers start at', start), byPart.label,
      h('p.dn-kiosk-hint', null, 'Subgroups, Grand Finals, custom group labels, and speed trophy counts are on ',
        h('a', { href: 'racing-groups' }, 'Advanced Groups & Finals'), '.'));
  };

  const awardsCard = () => h('div.dn-card.dn-stack', null,
    h('h2.dn-section-title', null, 'Awards'),
    toggle('At most one trophy per racer', 'one-trophy-per'),
    toggle('Offer the "Exclusively By Scout" award (a check-in checkbox)', 'use-xbs'),
    field('Its name', text('xbs-award', 'xbs-award', { placeholder: 'Exclusively By Scout' })),
    h('p.dn-kiosk-hint', null, 'Speed trophy counts are on ', h('a', { href: 'plan' }, 'Plan the Race'),
      '; judged awards, voting, and presentation are on ', h('a', { href: 'awards' }, 'Awards'), '.'));

  const scoringCard = () => {
    const method = v('max-runs-per-car', '0') !== '0' ? 'abbreviated' : on('rotation-schedule') ? 'rotation' : 'normal';
    const sched = select([['normal', 'Normal (recommended)'], ['abbreviated', 'Each car runs once (for very large fields)'],
      ['rotation', 'Lane rotation (cars shift one lane each heat)']], method, {
      onchange: (ev: Event) => {
        const m = (ev.target as HTMLSelectElement).value;
        void save({ 'max-runs-per-car': m === 'abbreviated' ? 1 : 0, 'rotation-schedule': m === 'rotation' ? 1 : 0 });
      },
    });
    return h('div.dn-card.dn-stack', null,
      h('h2.dn-section-title', null, 'Scoring & scheduling'),
      toggle('Race by points (finish place) instead of times', 'use-points'),
      field('Score each racer by', choice('scoring', [['0', 'Average of all their heats'], ['1', 'Average, dropping their slowest heat'],
        ['2', 'Their single fastest heat']], 'scoring', '0')),
      field('Schedules', sched),
      toggle(`Interleave heats from different ${data.labels.group.toLowerCase()}s`, 'use-master-sched'));
  };

  const folderField = (label: string, name: 'photo-dir' | 'car-photo-dir' | 'video-dir') => {
    const f = data.folders[name];
    return field(label, input({ value: f.path, disabled: data.locked, onchange: async (ev: Event) => {
      await save({ [name]: (ev.target as HTMLInputElement).value.trim() });
      await load();
    } }), f.trouble ?? (data.locked ? 'Folder settings are locked on this server.' : undefined));
  };

  const photosCard = () => h('div.dn-card.dn-stack', null,
    h('h2.dn-section-title', null, 'Photos & video'),
    data.imageSets && data.imageSets.length > 1
      ? field('Image set (logos and screen art)', choice('images-dir', data.imageSets.map((s): [string, string] => [s, s]), 'images-dir', 'Generic')) : null,
    field('Photos on Now Racing', choice('photos-on-now-racing', [
      ['head', 'Racer photos'],
      ['car', 'Car photos'],
      ['0', 'None'],
    ], 'photos-on-now-racing', 'head')),
    toggle('Save replay videos', 'upload-videos'),
    data.hosted ? h('p.dn-kiosk-hint', null, 'Photos and replay videos are stored automatically in this race’s private cloud storage.') : [
      folderField('Racer photos folder', 'photo-dir'),
      folderField('Car photos folder', 'car-photo-dir'),
      folderField('Videos folder', 'video-dir'),
    ]);

  const draw = () => {
    clear(root, h('div.dn-coord-grid', null,
      h('div.dn-stack', null, trackCard(), scoringCard()),
      h('div.dn-stack', null, namesCard(), awardsCard(), photosCard())));
  };
  const load = async () => {
    data = await getJson<AllSettings>('api/settings-all');
    data.values['track-length'] ??= '40';
    draw();
  };
  load().catch(failed);
}
