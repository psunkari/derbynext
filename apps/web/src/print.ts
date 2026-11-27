// /print: shows the chosen document's options and subjects, and opens
// /render-document/<kind>/<Class> with them.

type Kind = 'racer' | 'award' | 'summary';

function optionValue(el: HTMLInputElement | HTMLSelectElement): unknown {
  switch (el.dataset['type']) {
    case 'bool':
      return (el as HTMLInputElement).checked;
    case 'int':
      return Number.parseInt(el.value, 10);
    case 'emblems': {
      // ['by-carno' | 'by-part' | 'none', emblem index, ...] in default order
      const mode = el.value;
      const count = Number(mode === 'by-part' ? el.dataset['partitions'] : el.dataset['centuries']) || 0;
      return [mode, ...Array.from({ length: count }, (_, i) => i)];
    }
    default:
      return el.value;
  }
}

/** The URL for the chosen document, or why it can't be printed yet. */
export function printUrl(kind: Kind, className: string, options: Record<string, unknown>,
  ids: string[], walkins: number, perPartition: boolean): string | { error: string } {
  if (kind === 'summary') ids = ['0']; // ids mean nothing here, but one is needed
  if (ids.length === 0 && walkins <= 0) {
    return { error: kind === 'award' ? 'Select at least one award.' : 'Select at least one racer.' };
  }
  const params = new URLSearchParams();
  if (kind === 'racer') params.set('walkins', `${Math.max(0, walkins)}${perPartition ? 'p' : ''}`);
  params.set('options', JSON.stringify(options));
  params.set('ids', ids.join(','));
  return `render-document/${kind}/${encodeURIComponent(className)}?${params.toString()}`;
}

export function initPrintPage(): void {
  const root = document.getElementById('dn-print-root');
  if (!root) return;
  const docSelect = document.getElementById('dn-print-doc') as HTMLSelectElement;
  const walkinsDiv = document.getElementById('dn-print-walkins') as HTMLElement;
  const walkinsCount = document.getElementById('dn-print-walkins-count') as HTMLInputElement;
  const walkinsPer = document.getElementById('dn-print-walkins-per') as HTMLInputElement;
  const openBtn = document.getElementById('dn-print-open') as HTMLButtonElement;
  const errEl = document.getElementById('dn-print-error') as HTMLElement;

  const chosen = (): { kind: Kind; className: string } => {
    const opt = docSelect.selectedOptions[0];
    return { kind: (opt?.dataset['kind'] ?? 'racer') as Kind, className: docSelect.value };
  };
  const subjects = (kind: string): HTMLElement | null => root.querySelector(`[data-subjects="${kind}"]`);

  const updateCounts = () => {
    for (const list of root.querySelectorAll<HTMLElement>('[data-subjects]')) {
      const boxes = list.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
      const n = Array.from(boxes).filter((b) => b.checked).length;
      const count = list.querySelector('.dn-print-count');
      if (count) count.textContent = `${n} of ${boxes.length} selected`;
    }
  };

  const reveal = () => {
    const { kind, className } = chosen();
    for (const el of root.querySelectorAll<HTMLElement>('.dn-print-options')) {
      el.hidden = el.dataset['doc'] !== className;
    }
    for (const k of ['racer', 'award'] as const) {
      const el = subjects(k);
      if (el) el.hidden = k !== kind;
    }
    walkinsDiv.hidden = kind !== 'racer';
    errEl.textContent = '';
  };

  for (const list of root.querySelectorAll<HTMLElement>('[data-subjects]')) {
    list.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-select]');
      if (!btn) return;
      const how = btn.dataset['select'];
      for (const box of list.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) {
        box.checked = how === 'all' || (how === 'passed' && box.dataset['passed'] === '1');
      }
      updateCounts();
    });
    list.addEventListener('change', updateCounts);
  }

  docSelect.addEventListener('change', reveal);
  openBtn.addEventListener('click', () => {
    const { kind, className } = chosen();
    const options: Record<string, unknown> = {};
    const block = root.querySelector<HTMLElement>(`.dn-print-options[data-doc="${className}"]`);
    for (const el of block?.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-opt]') ?? []) {
      options[el.dataset['opt'] ?? ''] = optionValue(el);
    }
    const list = kind === 'summary' ? null : subjects(kind);
    const ids = list
      ? Array.from(list.querySelectorAll<HTMLInputElement>('input[type=checkbox]')).filter((b) => b.checked).map((b) => b.value)
      : [];
    const url = printUrl(kind, className, options, ids, Number.parseInt(walkinsCount.value, 10) || 0, walkinsPer.checked);
    if (typeof url !== 'string') {
      errEl.textContent = url.error;
      return;
    }
    errEl.textContent = '';
    window.open(url, '_blank');
  });

  reveal();
  updateCounts();
}
