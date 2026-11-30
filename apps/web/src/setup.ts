// /setup, Race Files / Backups: which race this is (Desktop: new race, open
// another, or a database file), copying setup from another race or .zip/.sqlite
// archive, full .zip backup & restore (Desktop <-> Hosted), and clearing data.

import { action, byId, clear, confirmDialog, dialog, failed, field, getJson, h, input, select, toast } from './ui.ts';

interface CopyableRace { id: string; label: string }

interface Details {
  locked: boolean;
  configured: boolean;
  database: { file: string | null; folder: string | null; name: string | null; status: string; writable: boolean };
  schema: { status: string; button: string };
  counts: { nracers: number; nawards: number; nheats: number; nresults: number };
  groups: { label: string; plural: string };
  dataDir: string;
  races: { relpath: string; database: string }[];
  copyableRaces?: CopyableRace[];
  ranks: number;
  hosted?: boolean;
  media?: { bytes: number; capBytes: number } | null;
  retention?: {
    raceDate: string;
    cleanupDate: string | null;
    extended: boolean;
    cleanedAt: string | null;
    canExtend: boolean;
    canCleanup?: boolean;
  } | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const megabytes = (bytes: number) => bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0)} MB`;

function mediaUsage(m: { bytes: number; capBytes: number }): HTMLElement {
  const share = m.capBytes > 0 ? m.bytes / m.capBytes : 1;
  const line = h('p', null, `Photos and videos: ${megabytes(m.bytes)} of ${megabytes(m.capBytes)} (${Math.min(100, Math.round(share * 100))}%).`);
  if (share < 0.9) return line;
  return h('div', null, line, h('div.dn-callout', { role: 'status' }, share >= 1
    ? 'This race has no room left for photos and videos: new ones are refused. Delete some, or ask the site\'s organizer for more room.'
    : 'This race is nearly out of room for photos and videos. Delete some you don\'t need, or ask the site\'s organizer for more room.'));
}

function retentionStatus(r: NonNullable<Details['retention']>, onExtend: () => void, onCleanup: () => void): HTMLElement {
  if (r.cleanedAt) {
    return h('p', null, `Personal data (photos, videos, family sign-ups) was deleted on ${r.cleanedAt.slice(0, 10)}. Race results stay.`);
  }
  const buttons = (r.canExtend || r.canCleanup)
    ? h('div.dn-toolbar', null,
        r.canExtend ? h('button.dn-btn', { type: 'button', onclick: onExtend }, 'Extend 30 Days (Once)') : null,
        r.canCleanup ? h('button.dn-btn.dn-btn-danger', { type: 'button', onclick: onCleanup }, 'Delete Photos & Sign-Up Links Now…') : null)
    : null;
  if (!r.raceDate || !r.cleanupDate) {
    return h('div', null,
      h('p.dn-kiosk-hint', null, 'No race date is set yet. Set it on ', h('a', { href: 'plan', style: 'color:var(--dn-link)' }, 'Plan the Race'),
        ' so DerbyNext knows when to clean up personal data (30 days after the race).'),
      buttons);
  }
  return h('div', null,
    h('p', null, `Personal data (photos, videos, family sign-ups) will be deleted on ${r.cleanupDate}`
      + `${r.extended ? ' (extended once — 60 days after the race)' : ' (30 days after the race)'}. Race results stay.`),
    buttons);
}

export function initSetupPage(): void {
  const root = byId('dn-setup-root');
  if (!root) return;
  let d: Details;

  const switchTo = async (values: Record<string, string>) => {
    await action('setup.nodata', values);
    toast('Race opened');
    setTimeout(() => location.reload(), 600);
  };

  const newRace = () => {
    const name = input({ placeholder: 'e.g. Pack 123 2027' });
    const copyOptions: [string, string][] = [
      ['', 'None — start fresh'],
      ...d.races.map((r): [string, string] => [r.relpath, r.relpath]),
    ];
    const copyFrom = d.races.length ? select(copyOptions, '') : null;
    void dialog({
      title: 'Start a new race',
      body: [
        h('p', null, `A new race gets its own folder${d.dataDir ? ` in ${d.dataDir}` : ''}, with an empty database and photo folders. The current race is kept and can be opened again.`),
        field('Name', name),
        copyFrom ? field('Copy setup from (optional)', copyFrom, 'Copies groups, awards, scenes, and track settings — without racers or results.') : null,
      ],
      ok: { label: 'Make Race', run: async () => {
        if (!name.value.trim()) throw new Error('Give the race a name.');
        const params: Record<string, string> = { 'ez-new': name.value.trim() };
        if (copyFrom?.value) params['copy_from'] = copyFrom.value;
        await switchTo(params);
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

  const copySetupFromSource = async (source: string) => {
    if (!source) return;
    try {
      const res = await fetch('api/race/copy-setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source }),
      });
      const data = await res.json() as { ok?: boolean; groups?: number; awards?: number; message?: string };
      if (!res.ok || !data.ok) throw new Error(data.message || 'Could not copy setup.');
      toast(`Copied ${plural(data.groups ?? 0, 'group')} and ${plural(data.awards ?? 0, 'award')}`);
      await load();
    } catch (err) {
      failed(err);
    }
  };

  const copySetupFromFile = async (file: File) => {
    const form = new FormData();
    form.set('file', file, file.name);
    try {
      const res = await fetch('api/race/copy-setup', { method: 'POST', body: form });
      const data = await res.json() as { ok?: boolean; groups?: number; awards?: number; message?: string };
      if (!res.ok || !data.ok) throw new Error(data.message || 'Could not copy setup from file.');
      toast(`Copied ${plural(data.groups ?? 0, 'group')} and ${plural(data.awards ?? 0, 'award')} from ${file.name}`);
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

  const cleanupRetention = async () => {
    if (!await confirmDialog('Delete photos & family sign-up links now?',
      'Download a .zip backup first if you want to keep photos. This permanently deletes all hosted racer/car photos, replay videos, and family sign-up links while keeping race standings and awards.',
      'Delete Personal Media Now', true)) return;
    try {
      await action('retention.cleanup', {});
      toast('Deleted hosted photos, videos, and family sign-up links');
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
    const copyInput = h('input', { type: 'file', accept: '.sqlite,.db,.zip', hidden: true });
    copyInput.addEventListener('change', () => {
      const f = copyInput.files?.[0];
      copyInput.value = '';
      if (f) void copySetupFromFile(f);
    });
    const raceInput = h('input', { type: 'file', accept: '.sqlite,.db,.zip', hidden: true });
    raceInput.addEventListener('change', () => {
      const f = raceInput.files?.[0];
      raceInput.value = '';
      if (f) void importRace(f);
    });
    const schemaOk = d.schema.status === 'ok';
    const ready = d.configured && schemaOk;
    const copyable = d.copyableRaces ?? [];
    const sourcePick = copyable.length
      ? select(copyable.map((r): [string, string] => [r.id, r.label]), copyable[0]!.id)
      : null;

    clear(root,
      d.locked ? h('div.dn-callout', null, 'Settings are locked on this server: the database can\'t be changed here.') : null,
      d.hosted ? (ready ? section('This race', h('p', null, `${plural(c.nracers, 'racer')}, ${plural(c.nheats, 'scheduled heat')}, `
        + `${plural(c.nresults, 'result')}, ${plural(c.nawards, 'award')}.`),
        h('p.dn-kiosk-hint', null, 'Getting this race ready, from the plan to awards, is on ', h('a', { href: './', style: 'color:var(--dn-link)' }, 'Home'),
          '. Your other races are on ', h('a', { href: '/account', style: 'color:var(--dn-link)' }, 'your account'), '.'),
        d.media ? mediaUsage(d.media) : null,
        d.retention ? retentionStatus(d.retention, extendRetention, cleanupRetention) : null) : null)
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
        section('Back up and move between Desktop & Hosted',
          h('p', null, 'One .zip archive holds the SQLite race database and every racer and car photo. Use it to back up, run offline on a trackside laptop, or upload finished results back to a hosted race.'),
          h('div.dn-toolbar', null,
            h('a.dn-btn.dn-btn-primary', { href: 'api/race/download' }, 'Download Race (.zip)'),
            h('button.dn-btn', { type: 'button', onclick: () => raceInput.click() }, 'Import Full Race (.zip or .sqlite)…'), raceInput,
            h('a.dn-btn', { href: 'export' }, 'Download Results (.xlsx / PDF / CSV)'))),
        section('Copy setup from last year’s race',
          c.nracers > 0
            ? h('p.dn-kiosk-hint', null, `This race already has ${plural(c.nracers, 'racer')}. Delete racers below first if you want to replace its groups, awards, and track setup from another race.`)
            : [
                h('p', null, 'Copies groups, subgroups, finals, custom awards, scenes, and track/scoring settings into this race — without bringing over old racers, photos, or results.'),
                sourcePick ? h('div.dn-toolbar', null,
                  sourcePick,
                  h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: () => void copySetupFromSource(sourcePick.value) }, 'Copy Setup')) : null,
                h('div.dn-toolbar', null,
                  h('button.dn-btn', { type: 'button', onclick: () => copyInput.click() }, 'Copy Setup from File (.zip or .sqlite)…'), copyInput),
              ] as unknown as HTMLElement),
        section('Clear out',
          h('p', null, 'For resetting parts of this race. These can\'t be undone, so download a .zip backup first.'),
          h('div.dn-toolbar', null,
            h('button.dn-btn', { type: 'button', disabled: !c.nresults, onclick: () => purge('results') }, `Delete Results (${c.nresults})`),
            h('button.dn-btn', { type: 'button', disabled: !c.nheats, onclick: () => purge('schedules') }, `Delete Schedules (${c.nheats})`),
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
