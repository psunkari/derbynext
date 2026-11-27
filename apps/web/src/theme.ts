// Light or dark: the header's switch goes Auto → Light → Dark, saved in this
// browser (dn-theme). Auto follows the device, and changes with it. The page
// starts in the right theme already (the shell's inline script).

type Pref = 'auto' | 'light' | 'dark';

const LABELS: Record<Pref, { icon: string; text: string }> = {
  auto: { icon: '◐', text: 'Auto: follows this device' },
  light: { icon: '☀', text: 'Light' },
  dark: { icon: '☾', text: 'Dark' },
};

function readPref(): Pref {
  try {
    const v = localStorage.getItem('dn-theme');
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function initThemeSwitch(): void {
  const btn = document.getElementById('dn-theme-btn');
  const root = document.documentElement;
  // Only pages whose shell set the theme follow it: TV screens and Instant
  // Replay keep their own look
  if (!root.hasAttribute('data-theme-follows')) return;
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  let pref = readPref();
  const apply = () => {
    const dark = pref === 'dark' || (pref === 'auto' && Boolean(media?.matches));
    root.dataset['theme'] = dark ? 'dark' : 'light';
    if (btn) {
      btn.textContent = LABELS[pref].icon;
      btn.title = `Theme: ${LABELS[pref].text}. Click to change.`;
      btn.setAttribute('aria-label', `Theme: ${LABELS[pref].text}`);
    }
  };
  btn?.addEventListener('click', () => {
    pref = pref === 'auto' ? 'light' : pref === 'light' ? 'dark' : 'auto';
    try {
      if (pref === 'auto') localStorage.removeItem('dn-theme');
      else localStorage.setItem('dn-theme', pref);
    } catch {
      // Private browsing: the choice lasts for this page only
    }
    apply();
  });
  media?.addEventListener('change', () => { if (pref === 'auto') apply(); });
  apply();
}
