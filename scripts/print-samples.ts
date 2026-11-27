// Prints every document from a sample race to PDF files, to look at (or to
// compare before and after a change to printing). Needs PDFKit (npm install).
//
//   node scripts/print-samples.ts [out-folder]      (default: print-samples)

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PdfkitSurface, loadPdfkit } from '../apps/server/src/printables/pdfkit-surface.ts';
import { CASES, render, sampleRace } from './tools/print-sample-race.ts';

const out = resolve(process.argv[2] ?? 'print-samples');
const pdfkit = await loadPdfkit();
if (!pdfkit) {
  console.error('PDFKit is missing: run npm install first.');
  process.exit(1);
}
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(tmpdir(), 'derbynext-samples-'));
try {
  const db = sampleRace(root);
  const seen = new Map<string, number>();
  for (const [kind, doc, query] of CASES) {
    const n = (seen.get(doc) ?? 0) + 1;
    seen.set(doc, n);
    const result = await render(db, new PdfkitSurface(pdfkit, doc), kind, doc, query);
    if (!('pdf' in result)) throw new Error(`${doc}: ${JSON.stringify(result)}`);
    const file = join(out, `${doc}${n > 1 ? `-${n}` : ''}.pdf`);
    writeFileSync(file, result.pdf);
    console.log(`${file}  ${JSON.stringify(query)}`);
  }
  db.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
