// Up Next page client module for DerbyNext.

import type { OndeckChartEntry, OndeckResponse } from './types.ts';

export function initOndeckPage(): void {
  const root = document.getElementById('dn-ondeck-root');
  if (!root) return;

  const nextEl = document.getElementById('dn-ondeck-next');
  const heatsEl = document.getElementById('dn-ondeck-heats');

  const render = (data: OndeckResponse): void => {
    if (nextEl) {
      nextEl.textContent = data.next ? `Next: Heat ${data.next.heat}` : 'No upcoming heats';
    }
    if (!heatsEl) return;

    heatsEl.replaceChildren();
    if (data.chart.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'dn-card';
      empty.style.color = 'var(--dn-muted)';
      empty.textContent = 'No heats scheduled yet.';
      heatsEl.appendChild(empty);
      return;
    }

    const groups = new Map<string, OndeckChartEntry[]>();
    for (const entry of data.chart) {
      const key = `${entry.roundid}:${entry.heat}`;
      const existing = groups.get(key);
      if (existing) {
        existing.push(entry);
      } else {
        groups.set(key, [entry]);
      }
    }

    for (const entries of groups.values()) {
      const first = entries[0];
      if (!first) continue;

      const isNext = data.next !== null && first.roundid === data.next.roundid && first.heat === data.next.heat;

      const card = document.createElement('div');
      card.className = 'dn-card';
      card.style.display = 'flex';
      card.style.flexDirection = 'column';
      card.style.gap = '10px';
      if (isNext) {
        card.style.borderColor = 'var(--dn-accent)';
        card.style.boxShadow = '0 0 0 1px var(--dn-accent)';
      }

      const header = document.createElement('div');
      header.style.display = 'flex';
      header.style.alignItems = 'center';
      header.style.justifyContent = 'space-between';
      header.style.gap = '8px';

      const title = document.createElement('div');
      title.style.fontWeight = '700';
      title.style.fontSize = '15px';
      title.textContent = `Heat ${first.heat}`;
      header.appendChild(title);

      if (isNext) {
        const badge = document.createElement('span');
        badge.className = 'dn-pill dn-mono';
        badge.style.fontSize = '11px';
        badge.style.fontWeight = '700';
        badge.style.borderColor = 'var(--dn-accent)';
        badge.style.color = 'var(--dn-accent)';
        badge.textContent = 'Next Up';
        header.appendChild(badge);
      } else if (first.masterheat !== null) {
        const master = document.createElement('span');
        master.className = 'dn-mono';
        master.style.fontSize = '12px';
        master.style.color = 'var(--dn-muted)';
        master.textContent = `Master #${first.masterheat}`;
        header.appendChild(master);
      }

      card.appendChild(header);

      const list = document.createElement('div');
      list.style.display = 'flex';
      list.style.flexDirection = 'column';
      list.style.gap = '6px';

      const sorted = [...entries].sort((a, b) => a.lane - b.lane);
      for (const entry of sorted) {
        const row = document.createElement('div');
        row.style.display = 'flex';
        row.style.alignItems = 'center';
        row.style.justifyContent = 'space-between';
        row.style.gap = '8px';
        row.style.padding = '6px 8px';
        row.style.borderRadius = '6px';
        row.style.background = 'var(--dn-bg)';
        row.style.border = '1px solid var(--dn-border)';
        row.style.fontSize = '13px';

        const left = document.createElement('div');
        left.style.display = 'flex';
        left.style.alignItems = 'center';
        left.style.gap = '8px';
        left.style.minWidth = '0';

        const laneEl = document.createElement('span');
        laneEl.className = 'dn-mono';
        laneEl.style.fontWeight = '700';
        laneEl.style.minWidth = '24px';
        laneEl.textContent = `L${entry.lane}`;

        const carEl = document.createElement('span');
        carEl.className = 'dn-mono dn-pill';
        carEl.style.fontSize = '11px';
        carEl.textContent = `#${entry.carnumber}`;

        const nameEl = document.createElement('span');
        nameEl.style.fontWeight = '500';
        nameEl.style.overflow = 'hidden';
        nameEl.style.textOverflow = 'ellipsis';
        nameEl.style.whiteSpace = 'nowrap';
        nameEl.textContent = entry.name || 'Empty Lane';

        left.append(laneEl, carEl, nameEl);
        row.appendChild(left);

        if (entry.result) {
          const resultEl = document.createElement('span');
          resultEl.className = 'dn-mono';
          resultEl.style.fontSize = '12px';
          resultEl.style.color = 'var(--dn-muted)';
          resultEl.style.flexShrink = '0';
          resultEl.textContent = entry.result;
          row.appendChild(resultEl);
        }

        list.appendChild(row);
      }

      card.appendChild(list);
      heatsEl.appendChild(card);
    }
  };

  const loadOndeck = async (): Promise<void> => {
    try {
      const res = await fetch('api/ondeck');
      if (!res.ok) return;
      const data = (await res.json()) as OndeckResponse;
      render(data);
    } catch {
      // Ignore transient network errors
    }
  };

  window.addEventListener('dn:state', () => {
    void loadOndeck();
  });

  void loadOndeck();
}
