// A Surface that lists what's drawn, in page coordinates, in the same form
// scripts/tools/pdf-events.ts reads from a PDF: so a document laid out here
// can be compared with a PDF of it, such as one DerbyNet made.

import { postscriptName } from './fonts.ts';
import { IDENTITY, apply, multiply } from './surface.ts';
import type { FontName, ImageSource, Matrix, Paint, PathCommand, Rgb, Surface } from './surface.ts';

/** [left, top, right, bottom] in points */
export type Box = [number, number, number, number];

export type DrawEvent =
  | { kind: 'text'; text: string; x: number; y: number; size: number; font: string; color: string; angle: number; alpha: number }
  | { kind: 'path'; box: Box; fill?: string; stroke?: string; lineWidth?: number; alpha: number }
  | { kind: 'image'; box: Box; pixels: [number, number]; alpha: number }
  | { kind: 'gradient'; box: Box; alpha: number };

export interface PageEvents {
  width: number;
  height: number;
  events: DrawEvent[];
}

export function hex(c: Rgb): string {
  return '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
}

export function boxOf(points: readonly (readonly [number, number])[]): Box {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** How much a transform scales lengths (its square root of determinant). */
export function scaleOf(m: Matrix): number {
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
}

export class RecordingSurface implements Surface {
  readonly pages: PageEvents[] = [];
  #ctm: Matrix = IDENTITY;
  #alpha = 1;
  readonly #stack: { ctm: Matrix; alpha: number }[] = [];

  #events(): DrawEvent[] {
    const page = this.pages.at(-1);
    if (!page) throw new Error('Nothing can be drawn before the first page');
    return page.events;
  }

  addPage(width: number, height: number): void {
    this.pages.push({ width, height, events: [] });
    this.#ctm = IDENTITY;
    this.#alpha = 1;
    this.#stack.length = 0;
  }

  save(): void {
    this.#stack.push({ ctm: this.#ctm, alpha: this.#alpha });
  }

  restore(): void {
    const top = this.#stack.pop();
    if (top) ({ ctm: this.#ctm, alpha: this.#alpha } = top);
  }

  transform(m: Matrix): void {
    this.#ctm = multiply(m, this.#ctm);
  }

  setOpacity(alpha: number): void {
    this.#alpha = alpha;
  }

  fillText(text: string, x: number, y: number, font: FontName, size: number, color: Rgb): void {
    const [px, py] = apply(this.#ctm, x, y);
    const m = this.#ctm;
    this.#events().push({
      kind: 'text', text, x: px, y: py, size: size * scaleOf(m), font: postscriptName(font), color: hex(color),
      angle: Math.round((Math.atan2(-m[1], m[0]) * 180) / Math.PI), alpha: this.#alpha,
    });
  }

  drawPath(path: readonly PathCommand[], paint: Paint): void {
    const points: [number, number][] = [];
    for (const cmd of path) {
      for (let i = 1; i + 1 < cmd.length; i += 2) points.push(apply(this.#ctm, cmd[i] as number, cmd[i + 1] as number));
    }
    this.#events().push({
      kind: 'path', box: boxOf(points),
      ...(paint.fill ? { fill: hex(paint.fill) } : {}),
      ...(paint.stroke ? { stroke: hex(paint.stroke), lineWidth: paint.lineWidth * scaleOf(this.#ctm) } : {}),
      alpha: this.#alpha,
    });
  }

  drawImage(image: ImageSource, x: number, y: number, width: number, height: number): void {
    const corners = [apply(this.#ctm, x, y), apply(this.#ctm, x + width, y + height)];
    this.#events().push({ kind: 'image', box: boxOf(corners), pixels: [image.width, image.height], alpha: this.#alpha });
  }

  fillLinearGradient(x: number, y: number, width: number, height: number): void {
    const corners = [apply(this.#ctm, x, y), apply(this.#ctm, x + width, y + height)];
    this.#events().push({ kind: 'gradient', box: boxOf(corners), alpha: this.#alpha });
  }

  finish(): Promise<Buffer> {
    return Promise.resolve(Buffer.from(JSON.stringify(this.pages)));
  }
}
