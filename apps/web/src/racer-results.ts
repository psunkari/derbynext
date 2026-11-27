// Racer Times page client module for DerbyNext.

import type { RacerResultsResponse } from './types.ts';

export function initRacerResultsPage(): void {
  const root = document.getElementById('dn-racer-results-root');
  if (!root) return;

  const searchInput = document.getElementById('dn-rr-search') as HTMLInputElement | null;
  const listEl = document.getElementById('dn-rr-list');

  let latestData: RacerResultsResponse | null = null;

  const render = (): void => {
    if (!listEl || !latestData) return;
    const data = latestData;
    const query = (searchInput?.value ?? '').trim().toLowerCase();

    const filtered = query
      ? data.racers.filter((r) => {
          return (
            r.name.toLowerCase().includes(query) ||
            String(r.carnumber).toLowerCase().includes(query) ||
            r.carname.toLowerCase().includes(query) ||
            r.className.toLowerCase().includes(query)
          );
        })
      : data.racers;

    listEl.replaceChildren();
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'dn-card';
      empty.style.padding = '16px';
      empty.style.textAlign = 'center';
      empty.style.color = 'var(--dn-muted)';
      empty.textContent = data.racers.length === 0 ? 'No racer results available yet.' : 'No racers match your search.';
      listEl.appendChild(empty);
      return;
    }

    for (const racer of filtered) {
      const card = document.createElement('div');
      card.className = 'dn-card';
      card.style.display = 'flex';
      card.style.flexDirection = 'column';
      card.style.gap = '12px';

      const header = document.createElement('div');
      header.style.display = 'flex';
      header.style.flexWrap = 'wrap';
      header.style.alignItems = 'center';
      header.style.justifyContent = 'space-between';
      header.style.gap = '8px';

      const titleGroup = document.createElement('div');
      titleGroup.style.display = 'flex';
      titleGroup.style.flexWrap = 'wrap';
      titleGroup.style.alignItems = 'center';
      titleGroup.style.gap = '8px';

      const carBadge = document.createElement('span');
      carBadge.className = 'dn-pill dn-mono';
      carBadge.style.fontWeight = '600';
      carBadge.textContent = `#${racer.carnumber}`;

      const nameEl = document.createElement('span');
      nameEl.style.fontWeight = '700';
      nameEl.style.fontSize = '15px';
      nameEl.textContent = racer.name;

      titleGroup.append(carBadge, nameEl);

      if (racer.carname) {
        const carNameEl = document.createElement('span');
        carNameEl.style.fontSize = '13px';
        carNameEl.style.color = 'var(--dn-muted)';
        carNameEl.textContent = racer.carname;
        titleGroup.appendChild(carNameEl);
      }

      header.appendChild(titleGroup);

      if (racer.className) {
        const classBadge = document.createElement('span');
        classBadge.className = 'dn-pill';
        classBadge.style.fontSize = '12px';
        classBadge.textContent = racer.className;
        header.appendChild(classBadge);
      }

      card.appendChild(header);

      if (racer.heats.length === 0) {
        const noHeats = document.createElement('div');
        noHeats.style.fontSize = '13px';
        noHeats.style.color = 'var(--dn-muted)';
        noHeats.textContent = 'No heats recorded yet.';
        card.appendChild(noHeats);
      } else {
        const tableWrap = document.createElement('div');
        tableWrap.style.overflowX = 'auto';

        const table = document.createElement('table');
        table.style.width = '100%';
        table.style.borderCollapse = 'collapse';
        table.style.fontSize = '13px';

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        headRow.style.borderBottom = '1px solid var(--dn-border)';
        headRow.style.textAlign = 'left';
        headRow.style.color = 'var(--dn-muted)';

        const headers = ['Round', 'Heat', 'Lane', data.usePoints ? 'Place' : 'Time / Place'];
        for (const label of headers) {
          const th = document.createElement('th');
          th.style.padding = '6px 10px';
          th.style.fontWeight = '600';
          th.textContent = label;
          headRow.appendChild(th);
        }
        thead.appendChild(headRow);

        const tbody = document.createElement('tbody');
        for (const heat of racer.heats) {
          const tr = document.createElement('tr');
          tr.style.borderBottom = '1px solid var(--dn-border)';

          const resultText = data.usePoints
            ? heat.finishplace !== null
              ? `#${heat.finishplace}`
              : '—'
            : [heat.finishtime ? `${heat.finishtime}s` : '—', heat.finishplace !== null ? `#${heat.finishplace}` : '']
                .filter(Boolean)
                .join(' · ');

          const cells = [
            `R${heat.round}${heat.className ? ` (${heat.className})` : ''}`,
            `H${heat.heat}`,
            `L${heat.lane}`,
            resultText,
          ];

          cells.forEach((text, idx) => {
            const td = document.createElement('td');
            td.style.padding = '6px 10px';
            if (idx > 0) td.className = 'dn-mono';
            td.textContent = text;
            tr.appendChild(td);
          });

          tbody.appendChild(tr);
        }

        table.append(thead, tbody);
        tableWrap.appendChild(table);
        card.appendChild(tableWrap);
      }

      listEl.appendChild(card);
    }
  };

  const loadRacerResults = async (): Promise<void> => {
    try {
      const res = await fetch('api/racer-results');
      if (!res.ok) return;
      latestData = (await res.json()) as RacerResultsResponse;
      render();
    } catch {
      // Ignore transient network errors
    }
  };

  searchInput?.addEventListener('input', () => render());
  window.addEventListener('dn:state', () => {
    void loadRacerResults();
  });

  void loadRacerResults();
}
