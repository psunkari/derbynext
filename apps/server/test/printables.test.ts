// Printables: every document lays out on a sample race, and (where PDFKit
// and pdf.js are installed) the PDF PDFKit writes draws exactly what was
// laid out.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PdfkitSurface, loadPdfkit } from '../src/printables/pdfkit-surface.ts';
import { RecordingSurface } from '../src/printables/recording-surface.ts';
import type { PageEvents } from '../src/printables/recording-surface.ts';
import { compareEvents, pdfEvents } from '../../../scripts/tools/pdf-events.ts';
import { CASES, render, sampleRace, website } from '../../../scripts/tools/print-sample-race.ts';
import { printContext } from '../src/printables/context.ts';
import { renderDocument } from '../src/printables/render.ts';
import { SqliteDb } from '../src/db/typed-db.ts';

test('every printable lays out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'derbynext-print-'));
  try {
    const db = sampleRace(root);
    for (const [kind, doc, query] of CASES) {
      const surface = new RecordingSurface();
      const result = await render(db, surface, kind, doc, query);
      assert.ok('pdf' in result, `${doc}: ${JSON.stringify(result)}`);
      const events = surface.pages.flatMap((p) => p.events);
      assert.ok(events.length > 0, doc);
      if (kind === 'racer' && doc !== 'DriversLicenseBackDocument') {
        const texts = events.filter((e) => e.kind === 'text').map((e) => e.text);
        assert.ok(texts.some((t) => t.includes('Brontë') || t.includes('101')), `${doc} shows racers`);
      }
    }
    const license = new RecordingSurface();
    await render(db, license, 'racer', 'DriversLicenseDocument', { ids: '1', options: '{"date_of_issue":"July 4, 2026"}' });
    const texts = license.pages[0]!.events.flatMap((e) => (e.kind === 'text' ? [e.text] : []));
    assert.ok(texts.includes('Issued July 4, 2026'));
    assert.ok(license.pages[0]!.events.some((e) => e.kind === 'image' && e.pixels[0] === 1475), 'the racer photo');

    const missing = await render(db, new RecordingSurface(), 'racer', 'NoSuchDocument', {});
    assert.deepEqual(missing, { notFound: true });
    const bad = await render(db, new RecordingSurface(), 'racer', 'DriversLicenseDocument', { options: '{"date_of_issue":"someday"}' });
    assert.ok('html' in bad && bad.html.includes('Failed to parse time string'));
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PDFKit draws what was laid out', async (t) => {
  const pdfkit = await loadPdfkit();
  let pdfjsMissing = false;
  try {
    await import(process.env['PDFJS_DIST'] ?? 'pdfjs-dist/legacy/build/pdf.mjs');
  } catch {
    pdfjsMissing = true;
  }
  if (!pdfkit || pdfjsMissing) {
    t.skip('needs pdfkit and pdfjs-dist');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'derbynext-print-'));
  try {
    const db = sampleRace(root);
    for (const [kind, doc, query] of CASES) {
      const recorded = new RecordingSurface();
      await render(db, recorded, kind, doc, query);
      const surface = new PdfkitSurface(pdfkit, doc);
      const result = await render(db, surface, kind, doc, query);
      assert.ok('pdf' in result, doc);
      const drawn: PageEvents[] = await pdfEvents(new Uint8Array(result.pdf));
      const diffs = compareEvents(recorded.pages, drawn);
      assert.deepEqual(diffs, [], `${doc} ${JSON.stringify(query)}`);
    }
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a family certificate draws the awards it is given', async () => {
  const root = mkdtempSync(join(tmpdir(), 'derbynext-print-'));
  try {
    const db = sampleRace(root);
    const ctx = await printContext({
      db: new SqliteDb(db), cwd: website, homedir: null, configDirAsGiven: 'local', timezone: 'America/Los_Angeles',
      readAsset: (p) => { try { return readFileSync(join(website, p)); } catch { return undefined; } },
    });
    const surface = new RecordingSurface();
    const recipient = { carnumber: 101, firstname: 'Ava', lastname: 'Lopez', carname: 'Zoom', class: 'Lions', rank: 'Lions' };
    const result = await renderDocument(ctx, surface, 'award', 'SimpleAwardDocument', new URLSearchParams(), {
      awards: [{ awardid: -1, awardname: '3rd Fastest in Lions', awardtype: 'Speed', classid: null, rankid: null, racerid: 9, recipient }],
    });
    assert.ok('pdf' in result);
    const texts = surface.pages.flatMap((p) => p.events).flatMap((e) => (e.kind === 'text' ? [e.text] : []));
    assert.ok(texts.includes('3RD FASTEST IN LIONS'), texts.join(' | '));
    assert.ok(texts.some((t) => t.includes('Ava')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
