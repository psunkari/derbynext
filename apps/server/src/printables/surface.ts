// What printable documents draw on. Coordinates are points from the page's
// top left corner, y downward; transforms compose like PDF's "cm" operator.
// PdfkitSurface writes a PDF; RecordingSurface lists what was drawn, for tests.

/** Red, green, blue, each 0 to 1. */
export type Rgb = readonly [number, number, number];

/** [a, b, c, d, e, f]: (x, y) goes to (a·x + c·y + e, b·x + d·y + f). */
export type Matrix = readonly [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** m applied first, then n. */
export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export type PathCommand =
  | readonly ['M', number, number]
  | readonly ['L', number, number]
  | readonly ['C', number, number, number, number, number, number]
  | readonly ['Z'];

export interface Paint {
  fill?: Rgb;
  stroke?: Rgb;
  lineWidth: number;
}

/**
 * The fonts printables use: the classic documents' Helvetica, Times and Black
 * Chancery, and the current look's display face (bold condensed, for names
 * and numbers) and Inter (for small text). Their files: printables/fonts.ts.
 */
export type FontName =
  | 'helvetica' | 'helveticab' | 'helveticai' | 'helveticabi'
  | 'times' | 'timesb' | 'timesi' | 'timesbi'
  | 'courier' | 'courierb' | 'courieri' | 'courierbi'
  | 'black-chancery'
  | 'display' | 'displayb' | 'inter' | 'interb';

export interface ImageSource {
  /** Identifies the picture, so one used many times is embedded once. */
  key: string;
  data: Buffer;
  type: 'jpeg' | 'png';
  /** Pixels */
  width: number;
  height: number;
}

export interface Surface {
  addPage(width: number, height: number): void;
  save(): void;
  restore(): void;
  transform(m: Matrix): void;
  /** Opacity of what's drawn next, until changed or restored. */
  setOpacity(alpha: number): void;
  /** Text with its baseline starting at (x, y). */
  fillText(text: string, x: number, y: number, font: FontName, size: number, color: Rgb): void;
  drawPath(path: readonly PathCommand[], paint: Paint): void;
  drawImage(image: ImageSource, x: number, y: number, width: number, height: number): void;
  /** Fills the rectangle with colors from `from` at its left edge to `to` at its right. */
  fillLinearGradient(x: number, y: number, width: number, height: number, from: Rgb, to: Rgb): void;
  finish(): Promise<Buffer>;
}
