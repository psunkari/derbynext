// Draws every document from the sample race as PNG pictures, without PDFKit:
// for looking at layouts while working on them. Needs Playwright's Chromium.
//
//   node scripts/print-preview.ts [out-folder] [DocumentName...]
//   (PLAYWRIGHT_CORE, CHROME: where playwright-core and Chrome are, if not found)

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SvgSurface } from './tools/svg-surface.ts';
import { CASES, render, sampleRace } from './tools/print-sample-race.ts';

const [outArg, ...only] = process.argv.slice(2);
const out = resolve(outArg ?? 'print-preview');
mkdirSync(out, { recursive: true });
const { chromium } = (await import(process.env['PLAYWRIGHT_CORE'] ?? 'playwright-core')) as typeof import('playwright-core');
const browser = await chromium.launch(process.env['CHROME'] ? { executablePath: process.env['CHROME'] } : {});
const page = await browser.newPage();
const root = mkdtempSync(join(tmpdir(), 'derbynext-preview-'));
try {
  const db = sampleRace(root);
  const seen = new Map<string, number>();
  for (const [kind, doc, query] of CASES) {
    if (only.length && !only.includes(doc)) continue;
    const count = (seen.get(doc) ?? 0) + 1;
    seen.set(doc, count);
    const surface = new SvgSurface();
    const result = await render(db, surface, kind, doc, query);
    if (!('pdf' in result)) throw new Error(`${doc}: ${JSON.stringify(result)}`);
    for (const [i, svg] of surface.svgs().entries()) {
      const file = join(out, `${doc}${count > 1 ? `-${count}` : ''}${i > 0 ? `-p${i + 1}` : ''}.png`);
      const size = /width="([\d.]+)" height="([\d.]+)"/.exec(svg)!;
      await page.setViewportSize({ width: Math.ceil(Number(size[1]) * 1.5), height: Math.ceil(Number(size[2]) * 1.5) });
      await page.setContent(`<body style="margin:0">${svg.replace('<svg ', '<svg style="width:100%;height:auto" ')}</body>`);
      await page.waitForTimeout(150);
      await page.screenshot({ path: file, fullPage: true });
      console.log(file);
    }
  }
  db.close();
} finally {
  await browser.close();
  rmSync(root, { recursive: true, force: true });
}
