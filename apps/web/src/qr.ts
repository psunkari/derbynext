// QR codes on any page or screen: loads qrcode.min.js on first use.

declare const QRCode: new (el: HTMLElement, opts: { text: string; width: number; height: number }) => unknown;

let library: Promise<void> | null = null;

function loadLibrary(): Promise<void> {
  if (typeof QRCode !== 'undefined') return Promise.resolve();
  library ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/js/qrcode.min.js';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('qrcode.min.js'));
    document.head.appendChild(s);
  });
  return library;
}

/** Draws `text` as a QR code in `box` (or the text itself if the library can't load). */
export async function drawQr(box: HTMLElement, text: string, size: number): Promise<void> {
  try {
    await loadLibrary();
    box.replaceChildren();
    new QRCode(box, { text, width: size, height: size });
  } catch {
    box.textContent = text;
  }
}

/** Downloads `text` as a crisp PNG QR code with a white quiet-zone border. */
export async function downloadQrPng(text: string, filename: string, size = 512): Promise<void> {
  await loadLibrary();
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-9999px;top:-9999px;visibility:hidden';
  document.body.appendChild(host);
  try {
    new QRCode(host, { text, width: size, height: size });
    const srcCanvas = host.querySelector('canvas');
    const pad = Math.round(size * 0.08);
    const out = document.createElement('canvas');
    out.width = size + pad * 2;
    out.height = size + pad * 2;
    const ctx = out.getContext('2d');
    if (!ctx || !srcCanvas) throw new Error('QR canvas unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(srcCanvas, pad, pad, size, size);
    const a = document.createElement('a');
    a.href = out.toDataURL('image/png');
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    host.remove();
  }
}

/** Fills every element with a data-qr attribute on the page. */
export function drawPageQrs(): void {
  for (const el of document.querySelectorAll<HTMLElement>('[data-qr]')) {
    void drawQr(el, el.dataset.qr ?? '', Number(el.dataset.qrSize ?? 180));
  }
}
