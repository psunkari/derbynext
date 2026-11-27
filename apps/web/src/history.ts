// Race Log & Lane Bias page client module for DerbyNext.

import type { HistoryResponse } from './types.ts';

export function initHistoryPage(): void {
  const root = document.getElementById('dn-history-root');
  if (!root) return;

  const verdictEl = document.getElementById('dn-history-verdict');
  const lanesEl = document.getElementById('dn-history-lanes');
  const eventsEl = document.getElementById('dn-history-events');

  const render = (data: HistoryResponse): void => {
    if (verdictEl) {
      if (data.bias.noVariation) {
        verdictEl.textContent = 'No variation in recorded lane times.';
        verdictEl.style.color = 'var(--dn-muted)';
      } else if (data.bias.verdict) {
        const { biased, fStatistic, df1, df2, criticalValue } = data.bias.verdict;
        const critSuffix = criticalValue !== null ? `, critical = ${criticalValue.toFixed(2)}` : '';
        const stats = `F = ${fStatistic.toFixed(2)}, df = ${df1}/${df2}${critSuffix}`;
        if (biased) {
          verdictEl.textContent = `Statistically significant lane bias detected (${stats}).`;
          verdictEl.style.color = 'var(--dn-danger, #dc2626)';
        } else {
          verdictEl.textContent = `No significant lane bias detected (${stats}).`;
          verdictEl.style.color = 'var(--dn-ok, #16a34a)';
        }
      } else {
        verdictEl.textContent = 'Insufficient data for lane bias analysis.';
        verdictEl.style.color = 'var(--dn-muted)';
      }
    }

    if (lanesEl) {
      lanesEl.replaceChildren();
      if (data.bias.lanes.length === 0) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.style.padding = '12px';
        td.style.textAlign = 'center';
        td.style.color = 'var(--dn-muted)';
        td.textContent = 'No lane timing data recorded yet.';
        tr.appendChild(td);
        lanesEl.appendChild(tr);
      } else {
        for (const lane of data.bias.lanes) {
          const tr = document.createElement('tr');
          tr.style.borderBottom = '1px solid var(--dn-border)';

          const cells: Array<{ text: string; mono?: boolean; bold?: boolean }> = [
            { text: `Lane ${lane.lane}`, bold: true },
            { text: String(lane.runs), mono: true },
            { text: String(lane.dnfs), mono: true },
            { text: lane.mean.toFixed(3), mono: true },
            { text: lane.variance.toFixed(4), mono: true },
          ];

          for (const cell of cells) {
            const td = document.createElement('td');
            td.style.padding = '8px 12px';
            if (cell.mono) td.className = 'dn-mono';
            if (cell.bold) td.style.fontWeight = '600';
            td.textContent = cell.text;
            tr.appendChild(td);
          }

          lanesEl.appendChild(tr);
        }
      }
    }

    if (eventsEl) {
      eventsEl.replaceChildren();
      if (data.events.length === 0) {
        const empty = document.createElement('div');
        empty.style.fontSize = '13px';
        empty.style.color = 'var(--dn-muted)';
        empty.textContent = 'No race events recorded yet.';
        eventsEl.appendChild(empty);
      } else {
        for (const ev of data.events) {
          const row = document.createElement('div');
          row.style.display = 'flex';
          row.style.flexWrap = 'wrap';
          row.style.alignItems = 'baseline';
          row.style.gap = '8px';
          row.style.padding = '6px 10px';
          row.style.borderRadius = '6px';
          row.style.background = 'var(--dn-bg)';
          row.style.border = '1px solid var(--dn-border)';
          row.style.fontSize = '13px';

          const timeEl = document.createElement('span');
          timeEl.className = 'dn-mono';
          timeEl.style.fontSize = '12px';
          timeEl.style.color = 'var(--dn-muted)';
          timeEl.textContent = ev.received;
          row.appendChild(timeEl);

          if (ev.heat) {
            const heatEl = document.createElement('span');
            heatEl.className = 'dn-pill dn-mono';
            heatEl.style.fontSize = '11px';
            heatEl.textContent = ev.heat;
            row.appendChild(heatEl);
          }

          const textEl = document.createElement('span');
          textEl.textContent = ev.text;
          row.appendChild(textEl);

          eventsEl.appendChild(row);
        }
      }
    }
  };

  const loadHistory = async (): Promise<void> => {
    try {
      const res = await fetch('api/history');
      if (!res.ok) return;
      const data = (await res.json()) as HistoryResponse;
      render(data);
    } catch {
      // Ignore transient network errors
    }
  };

  void loadHistory();
}
