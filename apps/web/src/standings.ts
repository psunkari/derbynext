// Results page client module for DerbyNext.

import type { StandingsResponse, StandingsRow } from './types.ts';

export function initStandingsPage(): void {
  const root = document.getElementById('dn-standings-root');
  if (!root) return;

  const categorySelect = document.getElementById('dn-standings-category') as HTMLSelectElement | null;
  const tbody = document.getElementById('dn-standings-body');

  if (categorySelect?.parentElement) {
    const bar = document.createElement('div');
    bar.className = 'dn-toolbar';
    bar.style.marginLeft = 'auto';
    const csv = document.createElement('a');
    csv.className = 'dn-btn dn-btn-sm';
    csv.href = 'api/results/export.csv';
    csv.textContent = 'Download CSV';
    const pdf = document.createElement('a');
    pdf.className = 'dn-btn dn-btn-sm';
    pdf.href = 'api/results/export.pdf';
    pdf.textContent = 'Download PDF';
    bar.append(csv, pdf);
    categorySelect.parentElement.appendChild(bar);
  }

  let latestData: StandingsResponse | null = null;

  const populateCatalog = (data: StandingsResponse): void => {
    if (!categorySelect) return;
    const previous = categorySelect.value;
    categorySelect.replaceChildren();

    for (const entry of data.catalog) {
      const opt = document.createElement('option');
      opt.value = entry.key;
      opt.textContent = entry.name;
      categorySelect.appendChild(opt);
    }

    if (previous && data.catalog.some((c) => c.key === previous)) {
      categorySelect.value = previous;
    }
  };

  const renderRows = (): void => {
    if (!tbody || !latestData) return;
    const data = latestData;
    const selectedKey = categorySelect?.value ?? '';

    let rows: StandingsRow[] = data.rows;
    if (data.catalog.length > 0 && selectedKey.length > 0) {
      rows = data.rows
        .filter((row) => Object.hasOwn(row.places, selectedKey))
        .sort((a, b) => (Number(a.places[selectedKey]) || 9999) - (Number(b.places[selectedKey]) || 9999));
    }

    tbody.replaceChildren();
    if (rows.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 9;
      td.style.padding = '16px 14px';
      td.style.textAlign = 'center';
      td.style.color = 'var(--dn-muted)';
      td.textContent = 'No results yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const row of rows) {
      const tr = document.createElement('tr');
      tr.style.borderBottom = '1px solid var(--dn-border)';

      const placeText = selectedKey && Object.hasOwn(row.places, selectedKey) ? String(row.places[selectedKey]) : '—';
      const cells: Array<{ text: string; mono?: boolean; bold?: boolean }> = [
        { text: placeText, mono: true, bold: true },
        { text: `#${row.carnumber}`, mono: true },
        { text: row.name, bold: true },
        { text: row.carname || '—' },
        { text: row.className || '—' },
        { text: String(row.heats), mono: true },
        { text: row.avg || '—', mono: true },
        { text: row.best || '—', mono: true },
        { text: row.worst || '—', mono: true },
      ];

      for (const cell of cells) {
        const td = document.createElement('td');
        td.style.padding = '10px 14px';
        if (cell.mono) td.className = 'dn-mono';
        if (cell.bold) td.style.fontWeight = '600';
        td.textContent = cell.text;
        tr.appendChild(td);
      }

      tbody.appendChild(tr);
    }
  };

  const loadStandings = async (): Promise<void> => {
    try {
      const res = await fetch('api/standings');
      if (!res.ok) return;
      const data = (await res.json()) as StandingsResponse;
      latestData = data;
      populateCatalog(data);
      renderRows();
    } catch {
      // Ignore transient network errors
    }
  };

  categorySelect?.addEventListener('change', () => renderRows());
  window.addEventListener('dn:state', () => {
    void loadStandings();
  });

  void loadStandings();
}
