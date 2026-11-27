// /setup, Race Files: the race's file itself. Which race this is (a new
// race, another race, or a database file), its database, copying settings
// from another race, backups, and clearing things out. Getting a race
// ready, step by step, is the home page's checklist.

import { action, byId, clear, confirmDialog, dialog, failed, field, getJson, h, input, select, toast } from './ui.ts';

interface Details {
  locked: boolean;
  configured: boolean;
  database: { file: string | null; folder: string | null; name: string | null; status: string; writable: boolean };
  schema: { status: string; button: string };
  counts: { nracers: number; nawards: number; nheats: number; nresults: number };
  groups: { label: string; plural: string };
  dataDir: string;
  races: { relpath: string; database: string }[];
  ranks: number;
  /** A hosted race: it is the race at this address (no files to make, open or switch). */
  hosted?: boolean;
  /** Hosted: bytes of photos and videos kept, and the race's room for them. */
  media?: { bytes: number; capBytes: number } | null;
  /** Hosted: 30-day personal data cleanup schedule and one-time extension. */
  retention?: { raceDate: string; cleanupDate: string | null; extended: boolean; cleanedAt: string | null; canExtend: boolean } | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const megabytes = (bytes: number) => bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0)} MB`;

/** Hosted: room used for photos and videos, with a warning from 90%. */
function mediaUsage(m: { bytes: number; capBytes: number }): HTMLElement {
  const share = m.capBytes > 0 ? m.bytes / m.capBytes : 1;
  const line = h('p', null, `Photos and videos: ${megabytes(m.bytes)} of ${megabytes(m.capBytes)} (${Math.min(100, Math.round(share * 100))}%).`);
  if (share < 0.9) return line;
  return h('div', null, line, h('div.dn-callout', { role: 'status' }, share >= 1
    ? 'This race has no room left for photos and videos: new ones are refused. Delete some, or ask the site\'s organizer for more room.'
    : 'This race is nearly out of room for photos and videos. Delete some you don\'t need, or ask the site\'s organizer for more room.'));
}

function retentionStatus(r: NonNullable<Details['retention']>, onExtend: () => void): HTMLElement {
  if (r.cleanedAt) {
    return h('p', null, `Personal data (photos, videos, family sign-ups) was deleted on ${r.cleanedAt.slice(0, 10)}. Race results stay.`);
  }
  if (!r.raceDate || !r.cleanupDate) {
    return h('p.dn-kiosk-hint', null, 'No race date is set yet. Set it on ', h('a', { href: 'plan', style: 'color:var(--dn-link)' }, 'Plan the Race'),
      ' so DerbyNext knows when to clean up personal data (30 days after the race).');
  }
  return h('div', null,
    h('p', null, `Personal data (photos, videos, family sign-ups) will be deleted on ${r.cleanupDate}`
      + `${r.extended ? ' (extended once — 60 days after the race)' : ' (30 days after the race)'}. Race results stay.`),
    r.canExtend ? h('div.dn-toolbar', null, h('button.dn-btn', { type: 'button', onclick: onExtend }, 'Extend 30 Days (Once)')) : null);
}

export function initSetupPage(): void {
  const root = byId('dn-setup-root');
  if (!root) return;
  let d: Details;

  /** Switching races changes everything: reload once it's done. */
  const switchTo = async (values: Record<string, string>) => {
    await action('setup.nodata', values);
    toast('Race opened');
    setTimeout(() => location.reload(), 600);
  };

  const newRace = () => {
    const name = input({ placeholder: 'e.g. Pack 123 2026' });
    void dialog({
      title: 'Start a new race',
      body: [h('p', null, `A new race gets its own folder${d.dataDir ? ` in ${d.dataDir}` : ''}, with an empty database and photo folders. The current race is kept and can be opened again.`),
        field('Name', name)],
      ok: { label: 'Make Race', run: async () => {
        if (!name.value.trim()) throw new Error('Give the race a name.');
        await switchTo({ 'ez-new': name.value.trim() });
      } },
    });
  };

  const openRace = () => {
    const choice = select(d.races.map((r): [string, string] => [r.relpath, r.relpath]), '');
    void dialog({
      title: 'Open another race',
      body: d.races.length ? [h('p', null, 'Races in the races folder:'), field('Race', choice)] : h('p', null, 'There are no other races in the races folder.'),
      ok: d.races.length ? { label: 'Open', run: () => switchTo({ 'ez-old': choice.value }) } : undefined,
    });
  };

  const openFile = () => {
    const path = input({ value: d.database.file ?? '', placeholder: '/path/to/race.sqlite' });
    void dialog({
      title: 'Use a database file',
      body: [h('p', null, 'The full path, on this server, of a DerbyNet or DerbyNext SQLite database. A new file is made if there\'s none.'), field('Path', path)],
      ok: { label: 'Use It', run: async () => {
        if (!path.value.trim()) throw new Error('Give the path of the database file.');
        await switchTo({ connection_string: `sqlite:${path.value.trim()}` });
      } },
    });
  };

  const schemaAction = async () => {
    const reinit = d.schema.button === 're-initialize' || d.schema.button === 'initialize';
    if (d.schema.button === 're-initialize' && !await confirmDialog('Erase the whole race?',
      'Re-initializing deletes every racer, heat, result, award and setting in this race.', 'Erase Everything', true)) return;
    try {
      await action('database.execute', { script: reinit ? 'schema' : 'update-schema' });
      toast(reinit ? 'Database set up' : 'Database updated');
      await load();
    } catch (err) {
      failed(err);
    }
  };

  const purge = async (what: 'results' | 'schedules' | 'racers' | 'awards') => {
    const text = {
      results: `Delete all ${plural(d.counts.nresults, 'heat result')}? Heats stay scheduled.`,
      schedules: `Delete all ${plural(d.counts.nheats, 'scheduled heat')} and their results?`,
      racers: `Delete all ${plural(d.counts.nracers, 'racer')}, with their heats and results?`,
      awards: `Delete all ${plural(d.counts.nawards, 'award')}?`,
    }[what];
    if (!await confirmDialog('Delete?', text, 'Delete', true)) return;
    try {
      await action('database.purge', { purge: what });
      toast('Deleted');
      await load();
    } catch (err) {
      failed(err);
    }
  };

  const uploadPrefs = async (file: File) => {
    const form = new FormData();
    form.set('prefs', file, file.name);
    try {
      await action('preferences.upload', form);
      toast('Preferences loaded');
      await load();
    } catch (err) {
      failed(err);
    }
  };

  const extendRetention = async () => {
    if (!await confirmDialog('Extend data retention?',
      'This uses your race’s one-time 30-day extension (60 days total after the race date).', 'Extend 30 Days', false)) return;
    try {
      await action('retention.extend', {});
      toast('Extended by 30 days');
      await load();
    } catch (err) {
      failed(err);
    }
  };

  const importRace = async (file: File) => {
    if (!await confirmDialog('Replace this race?',
      `Importing "${file.name}" replaces all racers, groups, settings, schedule, results, and awards in this race.`,
      'Replace and Import', true)) return;
    const form = new FormData();
    form.set('file', file, file.name);
    try {
      const res = await fetch('api/race/import', { method: 'POST', body: form });
      const data = await res.json() as { ok?: boolean; racers?: number; photos?: number; message?: string };
      if (!res.ok || !data.ok) throw new Error(data.message || 'Import failed.');
      toast(`Imported ${plural(data.racers ?? 0, 'racer')} and ${plural(data.photos ?? 0, 'photo')}`);
      await load();
    } catch (err) {
      failed(err);
    }
  };

  const section = (title: string, ...body: (HTMLElement | string | null)[]) =>
    h('div.dn-card.dn-stack.dn-setup-step', null, h('h2.dn-section-title', null, title), body);

  const draw = () => {
    const c = d.counts;
    const prefsInput = h('input', { type: 'file', accept: '.pref,.txt,text/plain', hidden: true });
    prefsInput.addEventListener('change', () => { if (prefsInput.files?.[0]) void uploadPrefs(prefsInput.files[0]); });
    const raceInput = h('input', { type: 'file', accept: '.sqlite,.db,.zip', hidden: true });
    raceInput.addEventListener('change', () => {
      const f = raceInput.files?.[0];
      raceInput.value = '';
      if (f) void importRace(f);
    });
    const schemaOk = d.schema.status === 'ok';
    const ready = d.configured && schemaOk;
    clear(root,
      d.locked ? h('div.dn-callout', null, 'Settings are locked on this server: the database can\'t be changed here.') : null,
      d.hosted ? (ready ? section('This race', h('p', null, `${plural(c.nracers, 'racer')}, ${plural(c.nheats, 'scheduled heat')}, `
        + `${plural(c.nresults, 'result')}, ${plural(c.nawards, 'award')}.`),
        h('p.dn-kiosk-hint', null, 'Getting this race ready, from the plan to awards, is on ', h('a', { href: './', style: 'color:var(--dn-link)' }, 'Home'),
          '. Your other races are on ', h('a', { href: '/account', style: 'color:var(--dn-link)' }, 'your account'), '.'),
        d.media ? mediaUsage(d.media) : null,
        d.retention ? retentionStatus(d.retention, extendRetention) : null) : null)
      : section('This race',
        d.database.file
          ? h('p', null, h('strong', null, d.database.name ?? ''), h('br'), h('span.dn-mono.dn-kiosk-hint', null, d.database.file))
          : h('p', null, 'No race database is set up.'),
        ready ? h('p.dn-kiosk-hint', null, `${plural(c.nracers, 'racer')}, ${plural(c.nheats, 'scheduled heat')}, `
          + `${plural(c.nresults, 'result')}, ${plural(c.nawards, 'award')}.`) : null,
        d.configured && !d.database.writable ? h('div.dn-callout', null, 'The database file is read-only.') : null,
        d.configured && !schemaOk ? h('div.dn-callout', null, d.schema.button === 'update'
          ? 'This database is from an older version and needs updating.' : 'This database is empty or not a race database.') : null,
        d.locked ? null : h('div.dn-toolbar', null,
          h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: newRace }, 'New Race…'),
          h('button.dn-btn', { type: 'button', onclick: openRace }, 'Open Another Race…'),
          h('button.dn-btn', { type: 'button', onclick: openFile }, 'Use a Database File…'),
          d.configured && (d.schema.button === 'update' || d.schema.button === 'initialize')
            ? h('button.dn-btn', { type: 'button', onclick: schemaAction },
              d.schema.button === 'update' ? 'Update Database' : 'Set Up Database') : null),
        ready ? h('p.dn-kiosk-hint', null, 'Getting this race ready, from the plan to awards, is on ', h('a', { href: './', style: 'color:var(--dn-link)' }, 'Home'), '.') : null),
      ready ? [
        section('Start from another race',
          h('p', null, 'A preferences file carries settings, groups and awards from one race to another, such as last year\'s.'),
          h('div.dn-toolbar', null,
            h('a.dn-btn', { href: 'preferences', download: 'derbynext.pref' }, 'Save Preferences File'),
            h('button.dn-btn', { type: 'button', onclick: () => prefsInput.click() }, 'Load Preferences File…'), prefsInput)),
        section('Back up and restore',
          h('p', null, 'Download the whole race (.zip with the SQLite database and photos) to open in local DerbyNext, or import a local race file.'),
          h('div.dn-toolbar', null,
            h('a.dn-btn.dn-btn-primary', { href: 'api/race/download' }, 'Download Race (.zip)'),
            h('button.dn-btn', { type: 'button', onclick: () => raceInput.click() }, 'Import Local Race (.sqlite or .zip)…'), raceInput,
            h('a.dn-btn', { href: 'export' }, 'Results & Snapshot'),
            h('a.dn-btn', { href: 'import?what=snapshot' }, 'Restore a Snapshot'))),
        section('Clear out',
          h('p', null, 'For reusing this race. These can\'t be undone, so back up first.'),
          h('div.dn-toolbar', null,
            h('button.dn-btn', { type: 'button', disabled: !c.nresults, onclick: () => purge('results') }, `Delete Results (${c.nresults})`),
            h('button.dn-btn', { type: 'button', disabled: !c.nheats, onclick: () => purge('schedules') }, `Delete Racing Order (${c.nheats})`),
            h('button.dn-btn', { type: 'button', disabled: !c.nracers, onclick: () => purge('racers') }, `Delete Racers (${c.nracers})`),
            h('button.dn-btn', { type: 'button', disabled: !c.nawards, onclick: () => purge('awards') }, `Delete Awards (${c.nawards})`)),
          d.locked || d.hosted || d.schema.button !== 're-initialize' ? null : h('div.dn-toolbar', null,
            h('button.dn-btn.dn-btn-danger', { type: 'button', onclick: schemaAction }, 'Erase Everything…'))),
      ] : null);
  };

  const load = async () => {
    d = await getJson<Details>('api/setup-details');
    draw();
  };
  load().catch(failed);
}
