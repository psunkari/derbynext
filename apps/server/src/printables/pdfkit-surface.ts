// A Surface that writes a PDF with PDFKit.

import type PDFDocument from 'pdfkit';
import type { PDFImage } from 'pdfkit';
import { fontData } from './fonts.ts';
import type { FontName, ImageSource, Matrix, Paint, PathCommand, Rgb, Surface } from './surface.ts';

type PDFKit = typeof PDFDocument;

let loaded: Promise<PDFKit | undefined> | undefined;

/** PDFKit, or undefined when it isn't installed. */
export function loadPdfkit(): Promise<PDFKit | undefined> {
  loaded ??= import('pdfkit').then((m) => m.default, () => undefined);
  return loaded;
}

/**
 * No kerning or joined letters (fi, fl): the layout measured each letter on
 * its own, as FPDF did. PDFKit passes these to fontkit, where an object turns
 * features off (a list would only add to the defaults).
 */
const NO_KERNING = { features: { kern: false, liga: false, clig: false, calt: false } } as unknown as Record<string, never>;

const color = (c: Rgb): [number, number, number] => [c[0] * 255, c[1] * 255, c[2] * 255];

export class PdfkitSurface implements Surface {
  readonly #doc: PDFDocument;
  readonly #chunks: Buffer[] = [];
  readonly #done: Promise<Buffer>;
  readonly #images = new Map<string, PDFImage>();
  readonly #registered = new Set<string>();

  /** Every font is embedded from website/fonts (printables/fonts.ts), only the letters used. */
  constructor(pdfkit: PDFKit, title?: string) {
    this.#doc = new pdfkit({ autoFirstPage: false, info: { Producer: 'DerbyNext', ...(title ? { Title: title } : {}) } });
    this.#doc.on('data', (chunk: Buffer) => this.#chunks.push(chunk));
    this.#done = new Promise((resolve, reject) => {
      this.#doc.on('end', () => resolve(Buffer.concat(this.#chunks)));
      this.#doc.on('error', reject);
    });
  }

  addPage(width: number, height: number): void {
    this.#doc.addPage({ size: [width, height], margin: 0 });
    // As FPDF drew them
    this.#doc.lineCap('square');
  }

  save(): void {
    this.#doc.save();
  }

  restore(): void {
    this.#doc.restore();
  }

  transform(m: Matrix): void {
    this.#doc.transform(...m);
  }

  setOpacity(alpha: number): void {
    this.#doc.opacity(alpha);
  }

  #font(font: FontName): string {
    // Registered under names of our own: PDFKit keeps its built-in Helvetica
    // under "Helvetica" and would use that instead of the embedded font
    const name = `dn-${font}`;
    if (!this.#registered.has(name)) {
      this.#doc.registerFont(name, fontData(font));
      this.#registered.add(name);
    }
    return name;
  }

  fillText(text: string, x: number, y: number, font: FontName, size: number, c: Rgb): void {
    this.#doc.font(this.#font(font)).fontSize(size).fillColor(color(c))
      .text(text, x, y, { lineBreak: false, baseline: 'alphabetic', ...NO_KERNING });
  }

  drawPath(path: readonly PathCommand[], paint: Paint): void {
    const doc = this.#doc;
    for (const cmd of path) {
      switch (cmd[0]) {
        case 'M': doc.moveTo(cmd[1], cmd[2]); break;
        case 'L': doc.lineTo(cmd[1], cmd[2]); break;
        case 'C': doc.bezierCurveTo(cmd[1], cmd[2], cmd[3], cmd[4], cmd[5], cmd[6]); break;
        case 'Z': doc.closePath(); break;
      }
    }
    if (paint.stroke) doc.lineWidth(paint.lineWidth);
    if (paint.fill && paint.stroke) doc.fillAndStroke(color(paint.fill), color(paint.stroke));
    else if (paint.fill) doc.fill(color(paint.fill));
    else if (paint.stroke) doc.stroke(color(paint.stroke));
  }

  drawImage(image: ImageSource, x: number, y: number, width: number, height: number): void {
    let opened = this.#images.get(image.key);
    if (!opened) {
      opened = this.#doc.openImage(image.data);
      this.#images.set(image.key, opened);
    }
    this.#doc.image(opened, x, y, { width, height });
  }

  fillLinearGradient(x: number, y: number, width: number, height: number, from: Rgb, to: Rgb): void {
    const gradient = this.#doc.linearGradient(x, y, x + width, y).stop(0, color(from)).stop(1, color(to));
    this.#doc.rect(x, y, width, height).fill(gradient);
  }

  finish(): Promise<Buffer> {
    this.#doc.end();
    return this.#done;
  }
}
