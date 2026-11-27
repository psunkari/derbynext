// Draws with every font, a picture and a gradient through PDFKit, and checks
// a PDF comes out. The build bundles this like the server and runs the
// bundle from elsewhere, to show PDFKit's data files made it into bundles.
//
//   node scripts/tools/pdfkit-smoke.ts <website-folder> [out.pdf]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrintCanvas, font } from '../../apps/server/src/printables/canvas.ts';
import { imageInfo } from '../../apps/server/src/printables/images.ts';
import { PdfkitSurface, loadPdfkit } from '../../apps/server/src/printables/pdfkit-surface.ts';
import { diskFiles, setWebsiteFiles } from '../../apps/server/src/http/static-files.ts';

// (No top-level await: the build bundles this as CommonJS.)
async function main(): Promise<void> {
  const [website, out] = process.argv.slice(2);
  if (!website) throw new Error('usage: pdfkit-smoke <website-folder> [out.pdf]');
  setWebsiteFiles(diskFiles(website));
  const pdfkit = await loadPdfkit();
  if (!pdfkit) throw new Error('PDFKit is missing');
  const canvas = new PrintCanvas(new PdfkitSurface(pdfkit), 'P', 'Letter');
  canvas.addPage();
  let y = 1;
  for (const family of ['Helvetica', 'Times', 'Courier']) {
    for (const style of ['', 'B', 'I', 'BI']) {
      canvas.drawSequence(1, (y += 0.3), [font(family, style, 14), `${family} ${style} Frères 123`]);
    }
  }
  canvas.addFont('BlackChancery', '', 'black-chancery');
  canvas.drawSequence(1, (y += 0.6), [font('BlackChancery', '', 30), 'Best in Show: Łukasz Šimek']);
  canvas.drawSequence(1, (y += 0.4), [font('Times', '', 14), 'Nguyễn Văn An, Олег, Zoë Müller, 李']);
  const png = readFileSync(join(website, 'print/docs/racer/license/yellow_racing_car.png'));
  canvas.image({ key: 'car', data: png, ...imageInfo(png)! }, 1, (y += 0.3), 2);
  canvas.linearGradient(1, 8, 3, 0.2, [255, 255, 255], [2, 56, 130]);
  canvas.horizontalBarcode(1, 9, 2, 0.25, 'PWDid001.');
  const pdf = await canvas.finish();
  if (pdf.subarray(0, 5).toString() !== '%PDF-' || pdf.length < 20000) throw new Error(`not a PDF (${pdf.length} bytes)`);
  if (out) writeFileSync(out, pdf);
  console.log(`made a ${pdf.length}-byte PDF`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
