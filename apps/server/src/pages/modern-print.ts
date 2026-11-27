// The body of /print: pick a document, set its options, choose the racers or
// awards it's for, then open /render-document/<kind>/<Class> with them
// (the browser side is apps/web/src/print.ts).

import { html, trusted } from '../http/html.ts';
import type { Html } from '../http/html.ts';
import { websiteFiles } from '../http/static-files.ts';
import { printContext } from '../printables/context.ts';
import type { OptionSpec, PrintableDocument, PrintContext } from '../printables/document.ts';
import { DOCUMENTS } from '../printables/render.ts';
import { RecordingSurface } from '../printables/recording-surface.ts';
import type { PageContext } from './pages.ts';

const KIND_ORDER = { racer: 1, award: 2, summary: 3 } as const;
const KIND_LABEL = { racer: 'For racers', award: 'For awards', summary: 'Summaries' } as const;

interface Entry {
  className: string;
  kind: keyof typeof KIND_ORDER;
  name: string;
  options: [string, OptionSpec][];
}

function shownValue(v: unknown): string {
  return v === undefined || v === null || v === false ? '' : v === true ? '1' : String(v);
}

async function optionControl(entry: Entry, opt: string, spec: OptionSpec, print: PrintContext): Promise<Html> {
  const id = `dn-opt-${entry.className}-${opt}`;
  const common = `data-opt="${opt}" data-type="${spec.type}"`;
  const row = (control: Html): Html => html`<label class="dn-print-opt" for="${id}">${control}</label>`;
  switch (spec.type) {
    case 'bool':
      return html`<label class="dn-print-opt dn-print-check" for="${id}">
        <input id="${id}" type="checkbox" ${trusted(common)}${spec.default ? trusted(' checked') : ''} />
        <span>${spec.desc}</span></label>`;
    case 'int':
      return row(html`<span>${spec.desc}</span><input id="${id}" type="number" class="dn-input" ${trusted(common)} value="${shownValue(spec.default)}" />`);
    case 'string':
      return row(html`<span>${spec.desc}</span><input id="${id}" type="text" class="dn-input" ${trusted(common)} value="${shownValue(spec.default)}" />`);
    case 'radio':
      return row(html`<span>${spec.desc}</span><select id="${id}" class="dn-select" ${trusted(common)}>
        ${(spec.values ?? []).map((v, i) => html`<option value="${v.value}"${i === 0 ? trusted(' selected') : ''}>${v.desc}</option>`)}
      </select>`);
    case 'emblems': {
      // Emblems keep their default order; reordering them is on the classic page.
      const maxCar = await print.db.value<number>('SELECT COALESCE(MAX(carnumber), 999) AS n FROM RegistrationInfo') ?? 999;
      const centuries = 1 + Math.trunc(Number(maxCar) / 100);
      const partitions = await print.db.value<number>('SELECT COUNT(*) AS n FROM Partitions') ?? 0;
      const part = print.settings.labels().partition.singular.toLowerCase();
      return row(html`<span>${spec.desc}</span><select id="${id}" class="dn-select" ${trusted(common)}
          data-centuries="${String(centuries)}" data-partitions="${String(partitions)}">
        <option value="by-carno" selected>By car number</option>
        <option value="by-part">By ${part}</option>
        <option value="none">None</option>
      </select>`);
    }
  }
}

interface SubjectRow { id: number; label: string; detail: string; passed: boolean }

async function racerRows(ctx: PageContext): Promise<SubjectRow[]> {
  const rows = await ctx.db.all<Record<string, string | number | null>>('SELECT racerid, carnumber, firstname, lastname, class, passedinspection'
    + ' FROM RegistrationInfo LEFT JOIN Classes ON RegistrationInfo.classid = Classes.classid'
    + ' ORDER BY carnumber, lastname, firstname');
  return rows.map((r) => ({
    id: Number(r['racerid']),
    label: `${r['carnumber'] ?? ''} ${r['firstname'] ?? ''} ${r['lastname'] ?? ''}`.trim(),
    detail: String(r['class'] ?? ''),
    passed: Number(r['passedinspection'] ?? 0) !== 0,
  }));
}

async function awardRows(ctx: PageContext): Promise<SubjectRow[]> {
  const rows = await ctx.db.all<Record<string, string | number | null>>('SELECT awardid, awardname, firstname, lastname, carnumber'
    + ' FROM Awards LEFT JOIN RegistrationInfo ON Awards.racerid = RegistrationInfo.racerid'
    + ' ORDER BY sort, awardid');
  return rows.map((r) => ({
    id: Number(r['awardid']),
    label: String(r['awardname'] ?? ''),
    detail: r['firstname'] === null ? 'No recipient yet' : `${r['carnumber'] ?? ''} ${r['firstname'] ?? ''} ${r['lastname'] ?? ''}`.trim(),
    passed: true,
  }));
}

function subjectList(kind: 'racer' | 'award', rows: SubjectRow[]): Html {
  const empty = kind === 'racer' ? 'No racers yet.' : 'No awards yet.';
  return html`<div class="dn-card dn-print-subjects" data-subjects="${kind}"${kind === 'award' ? trusted(' hidden') : ''}>
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
      <div style="font-weight:600;">${kind === 'racer' ? 'Racers' : 'Awards'}
        <span class="dn-print-count" style="font-weight:400;color:var(--dn-muted);font-size:12px;"></span></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button type="button" class="dn-btn" data-select="all">All</button>
        ${kind === 'racer' ? html`<button type="button" class="dn-btn" data-select="passed">Checked in</button>` : ''}
        <button type="button" class="dn-btn" data-select="none">None</button>
      </div>
    </div>
    ${rows.length === 0 ? html`<div style="font-size:13px;color:var(--dn-muted);">${empty}</div>` : html`
    <div class="dn-print-list">
      ${rows.map((r) => html`<label class="dn-print-check">
        <input type="checkbox" value="${String(r.id)}" data-passed="${r.passed ? '1' : '0'}" checked />
        <span>${r.label}</span><span style="color:var(--dn-muted);font-size:12px;margin-left:auto;">${r.detail}</span>
      </label>`)}
    </div>`}
  </div>`;
}

export async function printablesBody(ctx: PageContext, canPrint = true): Promise<Html> {
  const print = await printContext({
    db: ctx.db, cwd: ctx.cwd, homedir: ctx.site.homedir, configDirAsGiven: ctx.site.configDirAsGiven,
    timezone: ctx.site.timezone,
    readAsset: (p) => websiteFiles().get(p)?.body,
  });
  const entries: Entry[] = Object.entries(DOCUMENTS).filter(([, d]) => !d.alias).map(([className, { kind, make }]) => {
    const doc = new make(print, new RecordingSurface()) as PrintableDocument<unknown>;
    return { className, kind, name: doc.name, options: Object.entries(doc.availableOptions()) };
  });
  entries.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));
  const kinds = (['racer', 'award', 'summary'] as const).filter((k) => entries.some((e) => e.kind === k));
  // Each document's option controls (some look at the race, so they're made first)
  const controls = new Map(await Promise.all(entries.map(async (e) =>
    [e.className, await Promise.all(e.options.map(([opt, spec]) => optionControl(e, opt, spec, print)))] as const)));

  return html`
    <style>
      .dn-print-layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;align-items:start}
      @media (max-width:800px){.dn-print-layout{grid-template-columns:minmax(0,1fr)}}
      .dn-print-opt{display:flex;flex-direction:column;gap:4px;font-size:13px;margin-top:10px}
      .dn-print-check{display:flex;flex-direction:row;align-items:center;gap:8px;font-size:13px;padding:4px 0}
      .dn-print-list{max-height:420px;overflow:auto;display:flex;flex-direction:column}
      #dn-print-root [hidden]{display:none !important}
    </style>
    <div id="dn-print-root" style="display:flex;flex-direction:column;gap:16px;">
      <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
        <div>
          <div style="font-size:12px;color:var(--dn-muted);">Tools</div>
          <h1 style="margin:4px 0 0;font-size:22px;">Printing</h1>
        </div>
      </div>
      ${canPrint ? '' : html`<div class="dn-callout">Printing needs PDFKit, which isn’t installed here. Run <span class="dn-mono">npm install</span>, or use the DerbyNext app download, which includes it.</div>`}
      <div class="dn-print-layout">
        <div class="dn-card">
          <label class="dn-print-opt" for="dn-print-doc" style="margin-top:0;"><span style="font-weight:600;">Document</span>
            <select id="dn-print-doc" class="dn-select">
              ${kinds.map((k) => html`<optgroup label="${KIND_LABEL[k]}">
                ${entries.filter((e) => e.kind === k).map((e, i) => html`<option value="${e.className}" data-kind="${e.kind}"${k === kinds[0] && i === 0 ? trusted(' selected') : ''}>${e.name}</option>`)}
              </optgroup>`)}
            </select>
          </label>
          ${entries.map((e) => html`<div class="dn-print-options" data-doc="${e.className}" hidden>
            ${controls.get(e.className) ?? []}
          </div>`)}
          <div id="dn-print-walkins" class="dn-print-opt">
            <span>Extra blank copies for walk-ins</span>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <input id="dn-print-walkins-count" type="number" min="0" value="0" class="dn-input" style="max-width:100px;" />
              <label class="dn-print-check"><input id="dn-print-walkins-per" type="checkbox" checked /><span>Per ${ctx.settings.labels().partition.singular.toLowerCase()}</span></label>
            </div>
          </div>
          <div style="margin-top:16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <button type="button" id="dn-print-open" class="dn-btn dn-btn-primary">Open PDF</button>
            <span id="dn-print-error" style="font-size:12px;color:var(--dn-danger, #c33);"></span>
          </div>
        </div>
        <div>
          ${subjectList('racer', await racerRows(ctx))}
          ${subjectList('award', await awardRows(ctx))}
        </div>
      </div>
    </div>
  `;
}
