// QR codes on any page or screen: loads DerbyNet's qrcode.min.js on first use.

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

/** Fills every element with a data-qr attribute on the page. */
export function drawPageQrs(): void {
  for (const el of document.querySelectorAll<HTMLElement>('[data-qr]')) {
    void drawQr(el, el.dataset.qr ?? '', Number(el.dataset.qrSize ?? 180));
  }
}
