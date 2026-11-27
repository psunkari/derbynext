// Export page client module for DerbyNext.

import { loadXlsx } from './imports.ts';
import type { ExportResponse } from './types.ts';

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function serializeCsv(rows: unknown[][]): string {
  return rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
}

export function initExportPage(showToast: (msg: string) => void): void {
  const root = document.getElementById('dn-export-root');
  if (!root) return;

  const sheetsEl = document.getElementById('dn-export-sheets');

  const downloadSheet = (key: string, rows: unknown[][]): void => {
    const csv = serializeCsv(rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${key}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showToast(`Downloaded ${key}.csv`);
  };

  const render = (data: ExportResponse): void => {
    if (!sheetsEl) return;
    sheetsEl.replaceChildren();

    if (data.sheets.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'dn-card';
      empty.style.padding = '16px';
      empty.style.textAlign = 'center';
      empty.style.color = 'var(--dn-muted)';
      empty.textContent = 'No exportable sheets available.';
      sheetsEl.appendChild(empty);
      return;
    }

    for (const sheet of data.sheets) {
      const card = document.createElement('div');
      card.className = 'dn-card';
      card.style.display = 'flex';
      card.style.flexWrap = 'wrap';
      card.style.alignItems = 'center';
      card.style.justifyContent = 'space-between';
      card.style.gap = '12px';

      const info = document.createElement('div');
      const titleEl = document.createElement('div');
      titleEl.style.fontWeight = '700';
      titleEl.style.fontSize = '15px';
      titleEl.textContent = sheet.title;

      const countEl = document.createElement('div');
      countEl.style.fontSize = '13px';
      countEl.style.color = 'var(--dn-muted)';
      countEl.textContent = `${Math.max(0, sheet.rows.length - 1)} rows`;

      info.append(titleEl, countEl);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dn-btn dn-btn-primary';
      btn.textContent = 'Download CSV';
      btn.addEventListener('click', () => {
        downloadSheet(sheet.key, sheet.rows);
      });

      card.append(info, btn);
      sheetsEl.appendChild(card);
    }
  };

  const whole = document.getElementById('dn-export-whole');
  const today = new Date().toISOString().slice(0, 10);
  const workbookButtons = (data: ExportResponse): void => {
    if (!whole) return;
    whole.replaceChildren();
    const save = async (ext: 'xlsx' | 'ods' | 'xls') => {
      try {
        const xlsx = await loadXlsx();
        const wb = xlsx.utils.book_new();
        for (const sheet of data.sheets) xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(sheet.rows), sheet.title);
        xlsx.writeFile(wb, `derbynext-${today}.${ext}`, { bookType: ext === 'xls' ? 'biff8' : ext });
        showToast(`Saved derbynext-${today}.${ext}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    };
    for (const [ext, label] of [['xlsx', 'Excel Workbook (.xlsx)'], ['ods', 'OpenDocument (.ods)'], ['xls', 'Old Excel (.xls)']] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = ext === 'xlsx' ? 'dn-btn dn-btn-primary' : 'dn-btn';
      b.textContent = label;
      b.addEventListener('click', () => void save(ext));
      whole.appendChild(b);
    }
    const pdfLink = document.createElement('a');
    pdfLink.className = 'dn-btn';
    pdfLink.href = 'api/results/export.pdf';
    pdfLink.textContent = 'Results (PDF)';
    whole.appendChild(pdfLink);
    const csvLink = document.createElement('a');
    csvLink.className = 'dn-btn';
    csvLink.href = 'api/results/export.csv';
    csvLink.textContent = 'Results (CSV)';
    whole.appendChild(csvLink);
    // The snapshot holds everything, so only those who can set up the race get it
    if (document.getElementById('dn-export-root')?.dataset['snapshot'] !== '1') return;
    const snap = document.createElement('a');
    snap.className = 'dn-btn';
    snap.href = 'api/queries/snapshot.get';
    snap.download = `derbynext-snapshot-${today}.json`;
    snap.textContent = 'Snapshot (to restore later)';
    snap.title = 'The whole race, to restore with Import → Snapshot';
    whole.appendChild(snap);
  };

  const loadExport = async (): Promise<void> => {
    try {
      const res = await fetch('api/export');
      if (!res.ok) return;
      const data = (await res.json()) as ExportResponse;
      render(data);
      workbookButtons(data);
    } catch {
      // Ignore transient network errors
    }
  };

  void loadExport();
}
