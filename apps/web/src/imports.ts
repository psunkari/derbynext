// /import: bring a roster, awards or results in from a spreadsheet or CSV
// file, or restore a whole race from a snapshot. Spreadsheets are read in
// the browser (SheetJS, /js/xlsx.full.min.js); each row is sent to the race
// as the same import action DerbyNet used, with its outcome shown beside it.

import { ApiError, action, byId, checkbox, clear, confirmDialog, failed, field, h, input, select, toast } from './ui.ts';

interface Sheets { SheetNames: string[]; Sheets: Record<string, unknown> }
export interface XlsxLib {
  writeFile(wb: unknown, name: string, opts?: { bookType?: string }): void;
  read(data: ArrayBuffer, opts: { type: 'array'; codepage?: number }): Sheets;
  utils: {
    sheet_to_json(sheet: unknown, opts: { header: 1; defval: string; raw: false }): string[][];
    book_new(): unknown;
    book_append_sheet(wb: unknown, sheet: unknown, name: string): void;
    aoa_to_sheet(rows: unknown[][]): unknown;
  };
}

interface Column { field: string; name: string; required?: boolean; guesses: RegExp }
interface Kind {
  id: 'roster' | 'awards' | 'results';
  tab: string;
  action: 'racer.import' | 'award.import' | 'result.import';
  intro: string;
  /** Columns are matched by the user (roster, awards) or are fixed (results). */
  columns: Column[];
  fixed?: boolean;
  /** Whether the chosen columns are enough to import. */
  ready: (chosen: Set<string>) => string | null;
}

interface Props {
  partitionLabel: string;
  supergroupLabel: string;
  groupLabel: string;
  subgroupLabel: string;
  partitions: string[];
  racers: number;
  awards: number;
}

let xlsxLoading: Promise<XlsxLib> | null = null;
export function loadXlsx(): Promise<XlsxLib> {
  const w = window as unknown as { XLSX?: XlsxLib };
  if (w.XLSX) return Promise.resolve(w.XLSX);
  xlsxLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/js/xlsx.full.min.js';
    s.onload = () => (w.XLSX ? resolve(w.XLSX) : reject(new Error('The spreadsheet reader did not load.')));
    s.onerror = () => reject(new Error('The spreadsheet reader did not load.'));
    document.head.appendChild(s);
  });
  return xlsxLoading;
}

const ENCODINGS: [string, string][] = [
  ['65001', 'UTF-8'], ['1252', 'Western (Windows-1252, ISO-8859-1)'], ['10000', 'Mac OS Roman'],
  ['437', 'DOS Original'], ['850', 'DOS Latin-1'], ['1250', 'Central European (Windows-1250)'],
  ['1251', 'Cyrillic (Windows-1251)'], ['1253', 'Greek (Windows-1253)'], ['1254', 'Turkish (Windows-1254)'],
  ['932', 'Japanese (Shift-JIS)'], ['936', 'Simplified Chinese'], ['949', 'Korean'], ['950', 'Traditional Chinese'],
];

function kinds(p: Props): Kind[] {
  return [
    {
      id: 'roster',
      tab: 'Roster',
      action: 'racer.import',
      intro: 'Add racers from a spreadsheet or CSV file: one racer per row. Tell DerbyNext what each column holds.',
      columns: [
        { field: 'lastname', name: 'Last name', guesses: /^(last|last ?name|surname|family)/i },
        { field: 'firstname', name: 'First name', guesses: /^(first|first ?name|given)/i },
        { field: 'first-last', name: 'First & last name', guesses: /^(name|full ?name|racer|scout)$/i },
        { field: 'partition', name: p.partitionLabel, guesses: new RegExp(`^(${p.partitionLabel}|den|patrol|class|group)`, 'i') },
        { field: 'carnumber', name: 'Car number', guesses: /^(car ?(no|num|number|#)|number|#)/i },
        { field: 'carname', name: 'Car name', guesses: /^car ?name/i },
        { field: 'note_from', name: 'From', guesses: /^(from|note)/i },
        { field: 'exclude', name: 'Not eligible for awards', guesses: /^(exclude|ineligible)/i },
      ],
      ready: (c) => (c.has('first-last') || (c.has('firstname') && c.has('lastname'))) ? null
        : 'Choose the first and last name columns (or one column with both).',
    },
    {
      id: 'awards',
      tab: 'Awards',
      action: 'award.import',
      intro: 'Add awards from a spreadsheet or CSV file: one award per row, with its type, and optionally who can win it and the winner.',
      columns: [
        { field: 'awardname', name: 'Award name', guesses: /^(award|award ?name|name)$/i },
        { field: 'awardtype', name: 'Award type', guesses: /type|category/i },
        { field: 'classname', name: p.groupLabel, guesses: new RegExp(`^(${p.groupLabel}|class|group|den)`, 'i') },
        { field: 'subgroup', name: p.subgroupLabel, guesses: new RegExp(`^(${p.subgroupLabel}|rank|subgroup)`, 'i') },
        { field: 'carnumber', name: 'Winning car number', guesses: /car|winner/i },
      ],
      ready: (c) => (c.has('awardname') && c.has('awardtype')) ? null : 'Choose the award name and award type columns.',
    },
    {
      id: 'results',
      tab: 'Results',
      action: 'result.import',
      intro: 'Bring in heat results exported from another race (the Results sheet of an export). The columns must be in the export\'s order.',
      fixed: true,
      columns: ['Group', 'Round', 'Heat', 'Lane', 'First name', 'Last name', 'Car number', 'Car name', 'Finish time',
        'Finish place', 'Scale MPH (ignored)', 'Completed'].map((name, i) => ({
        field: ['class', 'round', 'heat', 'lane', 'firstname', 'lastname', 'carnumber', 'carname', 'finishtime',
          'finishplace', 'scale-mph', 'completed'][i]!, name, guesses: /$^/,
      })),
      ready: () => null,
    },
  ];
}

function spreadsheetImport(kind: Kind, props: Props): HTMLElement {
  const box = h('div.dn-stack');
  let workbook: Sheets | null = null;
  let file: File | null = null;
  let rows: string[][] = [];
  let mapping: string[] = [];
  const encoding = select(ENCODINGS, '65001');
  const sheet = select([]);
  const header = checkbox('The first row has column headings', true);
  const status = h('div.dn-import-status');
  const table = h('div.dn-table-wrap.dn-import-table');
  const go = h('button.dn-btn.dn-btn-primary', { type: 'button' }, `Import ${kind.tab}`);
  const fileInput = h('input', { type: 'file', accept: '.csv,.txt,.xlsx,.xls,.ods,text/csv', hidden: true });
  const drop = h('label.dn-import-drop', null, fileInput,
    h('div', null, h('strong', null, 'Choose a file'), ' or drop it here', h('br'),
      h('small', null, 'CSV, Excel (.xlsx, .xls) or OpenDocument (.ods)')));

  const dataRows = () => rows.slice(header.box.checked ? 1 : 0).filter((r) => r.some((c) => c.trim() !== ''));
  const chosen = () => new Set(mapping.filter(Boolean));

  const guess = () => {
    mapping = (rows[0] ?? []).map(() => '');
    if (kind.fixed) {
      mapping = kind.columns.map((c) => c.field);
      return;
    }
    if (!header.box.checked) return;
    const used = new Set<string>();
    (rows[0] ?? []).forEach((title, i) => {
      const col = kind.columns.find((c) => !used.has(c.field) && c.guesses.test(title.trim()));
      if (col) {
        mapping[i] = col.field;
        used.add(col.field);
      }
    });
    if (used.has('firstname') && used.has('lastname')) mapping = mapping.map((m) => (m === 'first-last' ? '' : m));
  };

  const summary = () => {
    const n = dataRows().length;
    const parts = [`${file?.name ?? 'The file'} has ${n} row${n === 1 ? '' : 's'} to import.`];
    if (kind.id === 'roster') {
      const col = mapping.indexOf('partition');
      if (col >= 0) {
        const names = new Set(dataRows().map((r) => (r[col] ?? '').trim()).filter(Boolean));
        const fresh = [...names].filter((n) => !props.partitions.includes(n));
        parts.push(`${names.size} ${props.partitionLabel.toLowerCase()}${names.size === 1 ? '' : 's'}`
          + (fresh.length ? ` (new: ${fresh.join(', ')})` : ' (all existing)') + '.');
      }
      if (props.racers > 0) parts.push(`The race already has ${props.racers} racers; these are added to them.`);
    }
    if (kind.id === 'awards' && props.awards > 0) parts.push(`The race already has ${props.awards} awards; these are added.`);
    const problem = kind.ready(chosen());
    clear(status, h('p', null, parts.join(' ')), problem ? h('p.dn-import-problem', null, problem) : null);
    go.disabled = problem !== null || n === 0;
  };

  const drawTable = () => {
    const width = Math.max(...rows.slice(0, 50).map((r) => r.length), kind.fixed ? kind.columns.length : 0);
    const options: [string, string][] = [['', '(ignore)'], ...kind.columns.map((c): [string, string] => [c.field, c.name])];
    const head = h('tr', null, h('th', null, ''), Array.from({ length: width }, (_, i) => h('th', null, kind.fixed
      ? (kind.columns[i]?.name ?? '(ignored)')
      : select(options, mapping[i] ?? '', {
        class: 'dn-import-col',
        onchange: (ev: Event) => {
          const v = (ev.target as HTMLSelectElement).value;
          mapping = mapping.map((m, j) => (j !== i && m === v && v ? '' : m));
          mapping[i] = v;
          drawTable();
        },
      }))));
    const shown = rows.slice(0, 200);
    const body = shown.map((r, ri) => h(`tr${ri === 0 && header.box.checked ? '.dn-import-header' : ''}`, { 'data-row': ri },
      h('td.dn-import-outcome', null, ri === 0 && header.box.checked ? 'Headings' : ''),
      Array.from({ length: width }, (_, i) => h(`td${mapping[i] ? '' : '.dim'}`, null, r[i] ?? ''))));
    clear(table, h('table.dn-table', null, h('thead', null, head), h('tbody', null, body)),
      rows.length > shown.length ? h('p.dn-kiosk-hint', null, `Showing the first ${shown.length} of ${rows.length} rows.`) : null);
    summary();
  };

  const loadSheet = async () => {
    if (!workbook) return;
    const xlsx = await loadXlsx();
    rows = xlsx.utils.sheet_to_json(workbook.Sheets[sheet.value]!, { header: 1, defval: '', raw: false })
      .map((r) => r.map((c) => String(c ?? '')));
    guess();
    drawTable();
  };

  const readFile = async (f: File) => {
    file = f;
    try {
      const xlsx = await loadXlsx();
      workbook = xlsx.read(await f.arrayBuffer(), { type: 'array', codepage: Number(encoding.value) });
      clear(sheet, workbook.SheetNames.map((n) => h('option', { value: n }, n)));
      sheet.value = workbook.SheetNames[0] ?? '';
      sheet.parentElement!.hidden = workbook.SheetNames.length < 2;
      options.hidden = false;
      await loadSheet();
    } catch (err) {
      failed(err);
    }
  };

  const runImport = async () => {
    const list = dataRows();
    const offset = rows.length - rows.slice(header.box.checked ? 1 : 0).length;
    go.disabled = true;
    let failures = 0;
    let done = 0;
    for (const [i, r] of rows.entries()) {
      if (i < offset) continue;
      if (!r.some((c) => c.trim() !== '')) continue;
      const values: Record<string, string> = {};
      mapping.forEach((f, col) => { if (f) values[f] = (r[col] ?? '').trim(); });
      const cell = table.querySelector<HTMLElement>(`tr[data-row="${i}"] .dn-import-outcome`);
      try {
        const reply = await action(kind.action, values);
        if (cell) {
          cell.textContent = typeof reply.warning === 'string' ? `OK — ${reply.warning}` : 'OK';
          cell.className = 'dn-import-outcome ok';
        }
      } catch (err) {
        failures++;
        if (cell) {
          cell.textContent = err instanceof ApiError || err instanceof Error ? err.message : String(err);
          cell.className = 'dn-import-outcome err';
        }
      }
      done++;
      clear(status, h('p', null, `Imported ${done} of ${list.length}…`));
    }
    clear(status, h('p', null, h('strong', null, 'Import complete.'), ` ${done - failures} imported`,
      failures ? h('span.dn-import-problem', null, `, ${failures} failed (see the rows marked in red)`) : null, '.'));
    toast(failures ? `Imported with ${failures} failure${failures === 1 ? '' : 's'}` : `${kind.tab} imported`, failures ? 'warn' : 'ok');
    if (kind.id === 'roster') props.racers += done - failures;
  };

  const options = h('div.dn-form-row', { hidden: true },
    field('Sheet', sheet), field('Text encoding', encoding, 'Only matters for CSV files.'), h('div', null, header.label));
  fileInput.addEventListener('change', () => { if (fileInput.files?.[0]) void readFile(fileInput.files[0]); });
  drop.addEventListener('dragover', (ev) => { ev.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (ev) => {
    ev.preventDefault();
    drop.classList.remove('over');
    const f = ev.dataTransfer?.files[0];
    if (f) void readFile(f);
  });
  sheet.addEventListener('change', () => void loadSheet());
  encoding.addEventListener('change', () => { if (file) void readFile(file); });
  header.box.addEventListener('change', () => { guess(); drawTable(); });
  go.addEventListener('click', () => void runImport());

  const extras = kind.id === 'roster'
    ? h('details.dn-card', null, h('summary', null, 'Names for the parts of your race'),
      h('div.dn-form-row', { style: 'margin-top:12px' },
        field('The whole roster is a', input({ value: props.supergroupLabel, onchange: (ev: Event) =>
          void action('settings.write', { 'supergroup-label': (ev.target as HTMLInputElement).value.trim() }).catch(failed) })),
        field('Each part of it is a', input({ value: props.partitionLabel, onchange: (ev: Event) => {
          props.partitionLabel = (ev.target as HTMLInputElement).value.trim();
          void action('settings.write', { 'partition-label': props.partitionLabel }).catch(failed);
        } }))))
    : null;
  clear(box, h('p', null, kind.intro), extras, drop, options, status, table, h('div.dn-toolbar', null, go));
  go.disabled = true;
  return box;
}

function snapshotRestore(): HTMLElement {
  const fileInput = h('input', { type: 'file', accept: '.xml,.json,application/json,text/xml' });
  const go = h('button.dn-btn.dn-btn-danger', { type: 'button', disabled: true }, 'Restore Snapshot');
  fileInput.addEventListener('change', () => { go.disabled = !fileInput.files?.length; });
  go.addEventListener('click', async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    if (!await confirmDialog('Replace the whole race?',
      `Restoring ${f.name} deletes every racer, heat, result and award in this race and replaces them with the snapshot's.`,
      'Replace Everything', true)) return;
    go.disabled = true;
    try {
      const form = new FormData();
      form.set('snapshot', f);
      const res = await fetch('api/actions/snapshot.put', { method: 'POST', body: form });
      const reply = await res.json().catch(() => null) as { ok?: boolean; message?: string } | null;
      if (!reply?.ok) throw new Error(reply?.message || `Couldn't restore the snapshot (${res.status}).`);
      toast('Snapshot restored');
      location.href = 'setup';
    } catch (err) {
      failed(err);
      go.disabled = false;
    }
  });
  return h('div.dn-stack', null,
    h('p', null, 'Restore a race from a snapshot made with Export → Snapshot. This replaces everything in this race.'),
    h('div.dn-callout', null, h('strong', null, 'Everything in the race now is deleted.'),
      ' Export a snapshot of it first if you might want it back.'),
    field('Snapshot file', fileInput), h('div.dn-toolbar', null, go));
}

export function initImportPage(): void {
  const root = byId('dn-import-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as Props;
  const all = kinds(props);
  const tabs: [string, string][] = [...all.map((k): [string, string] => [k.id, k.tab]), ['snapshot', 'Snapshot']];
  const panel = h('div.dn-card');
  const bar = h('div.dn-tabs');
  const show = (id: string) => {
    for (const b of bar.querySelectorAll('button')) b.classList.toggle('active', b.dataset.tab === id);
    const kind = all.find((k) => k.id === id);
    clear(panel, kind ? spreadsheetImport(kind, props) : snapshotRestore());
    history.replaceState(null, '', `import?what=${id}`);
  };
  for (const [id, label] of tabs) {
    bar.appendChild(h('button', { type: 'button', 'data-tab': id, onclick: () => show(id) }, label));
  }
  clear(root, bar, panel);
  const asked = new URLSearchParams(location.search).get('what') ?? 'roster';
  show(tabs.some(([id]) => id === asked) ? asked : 'roster');
}
