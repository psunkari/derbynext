// A Surface that draws each page as an SVG, with the printables' own fonts
// embedded: for looking at layouts where PDFKit isn't installed
// (scripts/print-preview.ts).

import { fontData, postscriptName } from '../../apps/server/src/printables/fonts.ts';
import { IDENTITY, multiply } from '../../apps/server/src/printables/surface.ts';
import type { FontName, ImageSource, Matrix, Paint, PathCommand, Rgb, Surface } from '../../apps/server/src/printables/surface.ts';

const hex = (c: Rgb): string => '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const n = (v: number): string => (Math.round(v * 100) / 100).toString();

export class SvgSurface implements Surface {
  readonly pages: { width: number; height: number; body: string[] }[] = [];
  readonly #fonts = new Set<FontName>();
  #ctm: Matrix = IDENTITY;
  #alpha = 1;
  readonly #stack: { ctm: Matrix; alpha: number }[] = [];

  #out(s: string): void {
    this.pages.at(-1)!.body.push(s);
  }

  #transform(): string {
    const m = this.#ctm;
    return m === IDENTITY ? '' : ` transform="matrix(${m.map(n).join(' ')})"`;
  }

  addPage(width: number, height: number): void {
    this.pages.push({ width, height, body: [] });
    this.#ctm = IDENTITY;
    this.#alpha = 1;
  }

  save(): void { this.#stack.push({ ctm: this.#ctm, alpha: this.#alpha }); }
  restore(): void { const t = this.#stack.pop(); if (t) ({ ctm: this.#ctm, alpha: this.#alpha } = t); }
  transform(m: Matrix): void { this.#ctm = multiply(m, this.#ctm); }
  setOpacity(alpha: number): void { this.#alpha = alpha; }

  fillText(text: string, x: number, y: number, font: FontName, size: number, color: Rgb): void {
    this.#fonts.add(font);
    this.#out(`<text x="${n(x)}" y="${n(y)}" font-family="${postscriptName(font)}" font-size="${n(size)}" fill="${hex(color)}"`
      + ` opacity="${this.#alpha}" style="font-kerning:none;font-variant-ligatures:none;white-space:pre"${this.#transform()}>${esc(text)}</text>`);
  }

  drawPath(path: readonly PathCommand[], paint: Paint): void {
    const d = path.map((c) => c[0] + (c.length > 1 ? ' ' + c.slice(1).map((v) => n(v as number)).join(' ') : '')).join(' ');
    this.#out(`<path d="${d}" fill="${paint.fill ? hex(paint.fill) : 'none'}"`
      + (paint.stroke ? ` stroke="${hex(paint.stroke)}" stroke-width="${n(paint.lineWidth)}"` : '')
      + ` opacity="${this.#alpha}"${this.#transform()}/>`);
  }

  drawImage(image: ImageSource, x: number, y: number, width: number, height: number): void {
    this.#out(`<image x="${n(x)}" y="${n(y)}" width="${n(width)}" height="${n(height)}" preserveAspectRatio="none"`
      + ` href="data:image/${image.type};base64,${image.data.toString('base64')}" opacity="${this.#alpha}"${this.#transform()}/>`);
  }

  fillLinearGradient(x: number, y: number, width: number, height: number, from: Rgb, to: Rgb): void {
    const id = `g${Math.random().toString(36).slice(2)}`;
    this.#out(`<defs><linearGradient id="${id}"><stop offset="0" stop-color="${hex(from)}"/><stop offset="1" stop-color="${hex(to)}"/></linearGradient></defs>`
      + `<rect x="${n(x)}" y="${n(y)}" width="${n(width)}" height="${n(height)}" fill="url(#${id})"${this.#transform()}/>`);
  }

  finish(): Promise<Buffer> {
    return Promise.resolve(Buffer.from(''));
  }

  /** Each page as a standalone SVG, its fonts embedded. */
  svgs(): string[] {
    const faces = [...this.#fonts].map((f) =>
      `@font-face{font-family:"${postscriptName(f)}";src:url(data:font/otf;base64,${fontData(f).toString('base64')})}`).join('');
    return this.pages.map((p) => `<svg xmlns="http://www.w3.org/2000/svg" width="${p.width}" height="${p.height}" viewBox="0 0 ${p.width} ${p.height}">`
      + `<style>${faces}</style><rect width="100%" height="100%" fill="#fff"/>${p.body.join('')}</svg>`);
  }
}
