// Present Awards page client module for DerbyNext.

import type { AwardItem, AwardsResponse } from './types.ts';

function formatRecipient(award: AwardItem): string {
  const name = [award.firstname, award.lastname].filter(Boolean).join(' ').trim();
  const car = award.carnumber !== null ? `#${award.carnumber}` : '';
  if (name && car) return `${name} (${car})`;
  return name || car || 'Unassigned';
}

export function initAwardsPage(showToast: (msg: string) => void): void {
  const root = document.getElementById('dn-awards-root');
  if (!root) return;

  const revealBtn = document.getElementById('dn-awards-reveal-btn') as HTMLButtonElement | null;
  const currentEl = document.getElementById('dn-awards-current');
  const listEl = document.getElementById('dn-awards-list');

  let latestData: AwardsResponse | null = null;

  document.getElementById('dn-awards-clear-btn')?.addEventListener('click', () => {
    void postPresent({ key: '', reveal: false }, 'Presentation cleared');
  });
  // Warn when no screen would show the presentation
  const noKiosk = document.getElementById('dn-awards-no-kiosk');
  const checkKiosks = async () => {
    try {
      const res = await fetch('api/kiosks');
      if (!res.ok || !noKiosk) return;
      const data = (await res.json()) as { kiosks: { page: string; age: number }[] };
      noKiosk.hidden = data.kiosks.some((k) => k.page.endsWith('award-presentations.kiosk'));
    } catch {
      // Not important
    }
  };
  void checkKiosks();
  setInterval(() => void checkKiosks(), 15000);

  const postPresent = async (payload: Record<string, unknown>, successMsg: string): Promise<void> => {
    try {
      const res = await fetch('api/awards/present', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        showToast(errData.message ?? 'Failed to update award presentation.');
        return;
      }
      const updated = (await res.json()) as AwardsResponse;
      render(updated);
      showToast(successMsg);
    } catch {
      showToast('Network error updating award presentation.');
    }
  };

  const render = (data: AwardsResponse): void => {
    latestData = data;
    const current = data.awards.find((a) => a.awardkey === data.currentKey);

    if (revealBtn) {
      revealBtn.textContent = data.revealed ? 'Hide Winner' : 'Reveal Winner';
      revealBtn.classList.toggle('dn-btn-primary', !data.revealed);
      revealBtn.disabled = !current;
    }

    if (currentEl) {
      currentEl.replaceChildren();
      if (!current) {
        const empty = document.createElement('div');
        empty.style.color = 'var(--dn-muted)';
        empty.style.fontSize = '14px';
        empty.textContent = 'No award selected. Choose an award below to present.';
        currentEl.appendChild(empty);
      } else {
        const wrap = document.createElement('div');
        wrap.style.display = 'flex';
        wrap.style.flexWrap = 'wrap';
        wrap.style.alignItems = 'center';
        wrap.style.justifyContent = 'space-between';
        wrap.style.gap = '12px';

        const left = document.createElement('div');
        const label = document.createElement('div');
        label.style.fontSize = '12px';
        label.style.fontWeight = '600';
        label.style.textTransform = 'uppercase';
        label.style.letterSpacing = '0.05em';
        label.style.color = 'var(--dn-muted)';
        label.textContent = 'Currently Presenting';

        const title = document.createElement('div');
        title.style.fontSize = '20px';
        title.style.fontWeight = '700';
        title.style.marginTop = '4px';
        title.textContent = current.awardname;

        const recipient = document.createElement('div');
        recipient.style.fontSize = '14px';
        recipient.style.marginTop = '4px';
        recipient.style.color = 'var(--dn-muted)';
        recipient.textContent = formatRecipient(current);

        left.append(label, title, recipient);

        const status = document.createElement('span');
        status.className = 'dn-pill dn-mono';
        status.style.fontSize = '12px';
        status.style.fontWeight = '600';
        status.textContent = data.revealed ? 'Winner Revealed' : 'Winner Hidden';

        wrap.append(left, status);
        currentEl.appendChild(wrap);
      }
    }

    if (!listEl) return;
    listEl.replaceChildren();
    if (data.awards.length === 0) {
      const empty = document.createElement('div');
      empty.style.padding = '16px';
      empty.style.textAlign = 'center';
      empty.style.color = 'var(--dn-muted)';
      empty.textContent = 'No awards configured yet.';
      listEl.appendChild(empty);
      return;
    }

    for (const a of data.awards) {
      const isCurrent = a.awardkey === data.currentKey;
      const row = document.createElement('div');
      row.style.display = 'flex';
      row.style.alignItems = 'center';
      row.style.justifyContent = 'space-between';
      row.style.gap = '12px';
      row.style.padding = '12px 16px';
      row.style.borderBottom = '1px solid var(--dn-border)';
      if (isCurrent) {
        row.style.background = 'var(--dn-bg)';
      }

      const info = document.createElement('div');
      info.style.minWidth = '0';

      const nameEl = document.createElement('div');
      nameEl.style.fontWeight = '600';
      nameEl.style.fontSize = '14px';
      nameEl.textContent = a.awardname;

      const metaEl = document.createElement('div');
      metaEl.style.fontSize = '13px';
      metaEl.style.color = 'var(--dn-muted)';
      const recipientParts = [
        [a.firstname, a.lastname].filter(Boolean).join(' ').trim(),
        a.carnumber !== null ? `#${a.carnumber}` : '',
        a.carname ?? '',
      ].filter((part) => part.length > 0);
      metaEl.textContent = recipientParts.join(' · ') || 'Unassigned';

      info.append(nameEl, metaEl);

      const presentBtn = document.createElement('button');
      presentBtn.type = 'button';
      presentBtn.className = isCurrent ? 'dn-btn dn-btn-primary' : 'dn-btn';
      presentBtn.textContent = 'Present';
      presentBtn.addEventListener('click', () => {
        void postPresent({ key: a.awardkey, reveal: false }, `Presenting: ${a.awardname}`);
      });

      row.append(info, presentBtn);
      listEl.appendChild(row);
    }
  };

  revealBtn?.addEventListener('click', () => {
    if (!latestData) return;
    const nextReveal = !latestData.revealed;
    void postPresent({ reveal: nextReveal }, nextReveal ? 'Winner revealed' : 'Winner hidden');
  });

  const loadAwards = async (): Promise<void> => {
    try {
      const res = await fetch('api/awards');
      if (!res.ok) return;
      const data = (await res.json()) as AwardsResponse;
      render(data);
    } catch {
      // Ignore transient network errors
    }
  };

  window.addEventListener('dn:state', () => {
    void loadAwards();
  });

  void loadAwards();
}
