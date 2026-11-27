// Family-friendly results export (CSV and PDF) from standings & awards.

import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { loadPdfkit } from '../printables/pdfkit-surface.ts';
import { exportAll, type Workbook } from './export-workbook.ts';

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function familySheets(workbook: Workbook): Workbook {
  // Include Standings sheets and Awards (skip raw Roster/Results unless needed)
  const picked = workbook.filter(([title]) => title.startsWith('Standings') || title === 'Awards');
  return picked.length > 0 ? picked : workbook;
}

/** Exports standings and awards as a UTF-8 CSV string. */
export async function exportResultsCsv(db: TypedDb): Promise<string> {
  const sheets = familySheets(await exportAll(db, { showRacerid: false }));
  const lines: string[] = [];
  for (const [title, rows] of sheets) {
    if (lines.length > 0) lines.push('');
    lines.push(escapeCsvCell(title));
    for (const row of rows) {
      lines.push(row.map(escapeCsvCell).join(','));
    }
  }
  return lines.join('\r\n') + '\r\n';
}

/** Exports standings and awards as a printable PDF buffer (or null if pdfkit is unavailable). */
export async function exportResultsPdf(db: TypedDb, settings: Settings): Promise<Buffer | null> {
  const PDFDocument = await loadPdfkit();
  if (!PDFDocument) return null;

  const sheets = familySheets(await exportAll(db, { showRacerid: false }));
  const eventName = settings.string('derbynext-event', 'DerbyNext Results');
  const margin = 48;
  const width = 612 - margin * 2;
  const pageBottom = 792 - margin;
  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: `${eventName} — Results`, Producer: 'DerbyNext' } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));

  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  doc.addPage({ size: [612, 792] });
  let y = margin;
  doc.font('Helvetica-Bold').fontSize(18).text(eventName, margin, y);
  y += 24;
  doc.font('Helvetica').fontSize(10).fillColor('#555555').text('Official Results & Awards', margin, y);
  doc.fillColor('#000000');
  y += 22;

  for (const [title, rows] of sheets) {
    if (rows.length === 0) continue;
    if (y > pageBottom - 60) {
      doc.addPage({ size: [612, 792] });
      y = margin;
    }
    doc.font('Helvetica-Bold').fontSize(13).text(title, margin, y);
    y += 18;

    for (const row of rows) {
      if (y > pageBottom - 16) {
        doc.addPage({ size: [612, 792] });
        y = margin;
      }
      const line = row.map((c) => (c === null || c === undefined ? '' : String(c))).filter((s) => s !== '').join('  ·  ');
      if (!line) continue;
      const isHeader = row === rows[0] || (rows[0]?.length === 1 && row === rows[1]);
      doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica').fontSize(isHeader ? 9.5 : 9).text(line, margin, y);
      y += isHeader ? 15 : 13;
    }
    y += 10;
  }

  doc.end();
  return await done;
}
