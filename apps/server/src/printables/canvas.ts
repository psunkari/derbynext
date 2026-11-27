// A drawing API with FPDF's semantics, which DerbyNet's printable documents
// were written against: measurements in the document's unit (inches here),
// text placed at its baseline, cells, colors that persist, FPDF's rules for
// sizing images, and the extensions DerbyNet used (rotation, opacity, rounded
// rectangles, ellipses, gradients, barcodes, and "sequences" of text in mixed
// fonts). Documents laid out with it land where DerbyNet's did. It draws on a
// Surface, in points.

import { code128, code128Length } from './barcode.ts';
import { drawable, textWidth } from './fonts.ts';
import { loadImage } from './images.ts';
import type { FontName, ImageSource, Matrix, PathCommand, Rgb, Surface } from './surface.ts';

export type Orientation = 'P' | 'L';
/** A named paper size, or [width, height] in inches. */
export type PageSize = 'Letter' | readonly [number, number];

/** In a sequence, a change of font before the text that follows. */
export interface FontChange {
  font: string;
  style: string;
  size: number;
}

export type Sequence = readonly (string | FontChange)[];

export function font(name: string, style: string, size: number): FontChange {
  return { font: name, style, size };
}

/** FPDF keeps colors as the PDF operators that set them ("0.502 g"). */
type ColorOp = string;

function colorOp(r: number, g: number | undefined, b: number | undefined, gray: string, rgb: string): ColorOp {
  // PHP's loose comparison: a missing component compares equal to 0.
  if ((r === 0 && (g ?? 0) === 0 && (b ?? 0) === 0) || g === undefined) return `${(r / 255).toFixed(3)} ${gray}`;
  return `${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${((b ?? 0) / 255).toFixed(3)} ${rgb}`;
}

function rgbOf(op: ColorOp): Rgb {
  const parts = op.split(' ');
  if (parts.length === 2) {
    const v = Number(parts[0]);
    return [v, v, v];
  }
  return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
}

const FONT_FILES: Readonly<Record<string, FontName>> = {
  'black-chancery': 'black-chancery',
};

const CORE_FONTS = new Set(['courier', 'helvetica', 'times', 'display', 'inter']);

/** The PDF graphics state, which transforms save and restore. */
interface GraphicsState {
  fill: ColorOp;
  stroke: ColorOp;
  lineWidth: number;
  alpha: number;
}

export class PrintCanvas {
  readonly #surface: Surface;
  /** Points per unit */
  readonly #k = 72;
  #w: number;
  #h: number;
  #page = 0;
  #x = 0;
  #y = 0;
  #lastHeight = 0;
  #leftMargin: number;
  #topMargin: number;
  #rightMargin: number;
  readonly #cellMargin: number;
  #autoPageBreak = true;
  #pageBreakTrigger = 0;

  #fillColor: ColorOp = '0 g';
  #drawColor: ColorOp = '0 G';
  #textColor: ColorOp = '0 g';
  /** Whether text needs its own color, the fill color being something else. */
  #colorFlag = false;
  #lineWidth: number;

  #fontFamily = '';
  #fontSizePt = 12;
  #fontSize = 12 / 72;
  #currentFont: FontName | undefined;
  readonly #fonts = new Map<string, FontName>();

  #state: GraphicsState = { fill: '0 g', stroke: '0 G', lineWidth: 0, alpha: 1 };
  readonly #saved: GraphicsState[] = [];
  readonly #images = new Map<string, ImageSource>();

  constructor(surface: Surface, orientation: Orientation, size: PageSize) {
    this.#surface = surface;
    const [w, h] = size === 'Letter' ? [612 / 72, 792 / 72] : size[0] > size[1] ? [size[1], size[0]] : [size[0], size[1]];
    [this.#w, this.#h] = orientation === 'P' ? [w, h] : [h, w];
    const margin = 28.35 / this.#k;
    this.#leftMargin = margin;
    this.#topMargin = margin;
    this.#rightMargin = margin;
    this.#cellMargin = margin / 10;
    this.#lineWidth = 0.567 / this.#k;
    this.setAutoPageBreak(true, 2 * margin);
  }

  get pageWidth(): number { return this.#w; }
  get pageHeight(): number { return this.#h; }
  get x(): number { return this.#x; }
  get y(): number { return this.#y; }

  /** The finished PDF; one with nothing in it still has a (blank) page. */
  finish(): Promise<Buffer> {
    if (this.#page === 0) this.addPage();
    return this.#surface.finish();
  }

  // --- pages and position -----------------------------------------------------

  addPage(): void {
    ++this.#page;
    this.#x = this.#leftMargin;
    this.#y = this.#topMargin;
    this.#surface.addPage(this.#w * this.#k, this.#h * this.#k);
    // A page starts with FPDF's colors and line width, and full opacity.
    this.#saved.length = 0;
    this.#state = { fill: this.#fillColor, stroke: this.#drawColor, lineWidth: this.#lineWidth, alpha: 1 };
  }

  setMargins(left: number, top: number, right?: number): void {
    this.#leftMargin = left;
    this.#topMargin = top;
    this.#rightMargin = right ?? left;
  }

  setAutoPageBreak(auto: boolean, margin = 0): void {
    this.#autoPageBreak = auto;
    this.#pageBreakTrigger = this.#h - margin;
  }

  setXY(x: number, y: number): void {
    this.#x = x >= 0 ? x : this.#w + x;
    this.#y = y >= 0 ? y : this.#h + y;
  }

  /** Moves to the start of the next line, by h or the last cell's height. */
  ln(h?: number): void {
    this.#x = this.#leftMargin;
    this.#y += h ?? this.#lastHeight;
  }

  // --- colors and lines -------------------------------------------------------

  /** One argument is a gray level; three are red, green and blue (0 to 255). */
  setDrawColor(r: number, g?: number, b?: number): void {
    this.#drawColor = colorOp(r, g, b, 'G', 'RG');
    if (this.#page > 0) this.#state.stroke = this.#drawColor;
  }

  setFillColor(r: number, g?: number, b?: number): void {
    this.#fillColor = colorOp(r, g, b, 'g', 'rg');
    this.#colorFlag = this.#fillColor !== this.#textColor;
    if (this.#page > 0) this.#state.fill = this.#fillColor;
  }

  setTextColor(r: number, g?: number, b?: number): void {
    this.#textColor = colorOp(r, g, b, 'g', 'rg');
    this.#colorFlag = this.#fillColor !== this.#textColor;
  }

  setLineWidth(width: number): void {
    this.#lineWidth = width;
    if (this.#page > 0) this.#state.lineWidth = width;
  }

  setAlpha(alpha: number): void {
    this.#state.alpha = alpha;
    this.#surface.setOpacity(alpha);
  }

  // --- shapes -----------------------------------------------------------------

  /** style: 'D' outlines (the default), 'F' fills, 'DF' does both. */
  rect(x: number, y: number, w: number, h: number, style = ''): void {
    const k = this.#k;
    this.#paint([['M', x * k, y * k], ['L', (x + w) * k, y * k], ['L', (x + w) * k, (y + h) * k],
      ['L', x * k, (y + h) * k], ['Z']], style);
  }

  line(x1: number, y1: number, x2: number, y2: number): void {
    const k = this.#k;
    this.#paint([['M', x1 * k, y1 * k], ['L', x2 * k, y2 * k]], 'D');
  }

  roundedRect(x: number, y: number, w: number, h: number, r: number, style = ''): void {
    const k = this.#k;
    const arc = (4 / 3) * (Math.sqrt(2) - 1);
    const path: PathCommand[] = [['M', (x + r) * k, y * k]];
    const curve = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void => {
      path.push(['C', x1 * k, y1 * k, x2 * k, y2 * k, x3 * k, y3 * k]);
    };
    let xc = x + w - r;
    let yc = y + r;
    path.push(['L', xc * k, y * k]);
    curve(xc + r * arc, yc - r, xc + r, yc - r * arc, xc + r, yc);
    xc = x + w - r;
    yc = y + h - r;
    path.push(['L', (x + w) * k, yc * k]);
    curve(xc + r, yc + r * arc, xc + r * arc, yc + r, xc, yc + r);
    xc = x + r;
    yc = y + h - r;
    path.push(['L', xc * k, (y + h) * k]);
    curve(xc - r * arc, yc + r, xc - r, yc + r * arc, xc - r, yc);
    xc = x + r;
    yc = y + r;
    path.push(['L', x * k, yc * k]);
    curve(xc - r, yc - r * arc, xc - r * arc, yc - r, xc, yc - r);
    // FPDF's rounded rectangle ends without closing its path.
    this.#paint(path, style);
  }

  circle(x: number, y: number, r: number, style = 'D'): void {
    this.ellipse(x, y, r, r, style);
  }

  ellipse(x: number, y: number, rx: number, ry: number, style = 'D'): void {
    const k = this.#k;
    const lx = (4 / 3) * (Math.SQRT2 - 1) * rx;
    const ly = (4 / 3) * (Math.SQRT2 - 1) * ry;
    const p = (px: number, py: number): [number, number] => [px * k, py * k];
    this.#paint([
      ['M', ...p(x + rx, y)],
      ['C', ...p(x + rx, y - ly), ...p(x + lx, y - ry), ...p(x, y - ry)],
      ['C', ...p(x - lx, y - ry), ...p(x - rx, y - ly), ...p(x - rx, y)],
      ['C', ...p(x - rx, y + ly), ...p(x - lx, y + ry), ...p(x, y + ry)],
      ['C', ...p(x + lx, y + ry), ...p(x + rx, y + ly), ...p(x + rx, y)],
    ], style);
  }

  /**
   * A shape from moves, lines and cubic curves, in the page's units:
   * ['M', x, y], ['L', x, y], ['C', x1, y1, x2, y2, x, y], ['Z'].
   */
  shape(commands: readonly PathCommand[], style = 'F'): void {
    const k = this.#k;
    this.#paint(commands.map((c): PathCommand => {
      switch (c[0]) {
        case 'M': return ['M', c[1] * k, c[2] * k];
        case 'L': return ['L', c[1] * k, c[2] * k];
        case 'C': return ['C', c[1] * k, c[2] * k, c[3] * k, c[4] * k, c[5] * k, c[6] * k];
        default: return ['Z'];
      }
    }), style);
  }

  /** A rectangle shading from from at its left edge to to at its right; colors 0 to 255. */
  linearGradient(x: number, y: number, w: number, h: number, from: readonly number[], to: readonly number[]): void {
    const k = this.#k;
    const color = (c: readonly number[]): Rgb =>
      [Number((c[0]! / 255).toFixed(3)), Number((c[1]! / 255).toFixed(3)), Number((c[2]! / 255).toFixed(3))];
    this.#surface.fillLinearGradient(x * k, y * k, w * k, h * k, color(from), color(to));
  }

  #paint(path: PathCommand[], style: string): void {
    const fill = style === 'F' || style === 'FD' || style === 'DF';
    const stroke = style !== 'F';
    this.#surface.drawPath(path, {
      ...(fill ? { fill: rgbOf(this.#state.fill) } : {}),
      ...(stroke ? { stroke: rgbOf(this.#state.stroke) } : {}),
      lineWidth: this.#state.lineWidth * this.#k,
    });
  }

  // --- transforms -------------------------------------------------------------

  startTransform(): void {
    this.#saved.push({ ...this.#state });
    this.#surface.save();
  }

  stopTransform(): void {
    this.#state = this.#saved.pop() ?? this.#state;
    this.#surface.restore();
  }

  /** Turns what's drawn next counterclockwise by angle degrees about (x, y). */
  rotate(angle: number, x = this.#x, y = this.#y): void {
    const px = x * this.#k;
    const py = y * this.#k;
    const rad = (angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const m: Matrix = [cos, -sin, sin, cos, px - cos * px - sin * py, py + sin * px - cos * py];
    this.#surface.transform(m);
  }

  // --- text -------------------------------------------------------------------

  /** Makes a font available; only Black Chancery is known besides the core fonts. */
  addFont(family: string, style = '', file = ''): void {
    const key = family.toLowerCase() + style.toUpperCase();
    const name = FONT_FILES[file];
    if (!name) throw new Error(`Could not include font definition file: ${file}`);
    this.#fonts.set(key, name);
  }

  setFont(family: string, style = '', size = 0): void {
    let fam = family === '' ? this.#fontFamily : family.toLowerCase();
    let st = style.toUpperCase().replaceAll('U', '');
    if (st === 'IB') st = 'BI';
    if (size === 0) size = this.#fontSizePt;
    let key = fam + st;
    let name = this.#fonts.get(key);
    if (!name) {
      if (fam === 'arial') fam = 'helvetica';
      if (!CORE_FONTS.has(fam)) throw new Error(`Undefined font: ${fam} ${st}`);
      key = fam + st;
      name = (fam + st.toLowerCase()) as FontName;
      this.#fonts.set(key, name);
    }
    this.#fontFamily = fam;
    this.#fontSizePt = size;
    this.#fontSize = size / this.#k;
    this.#currentFont = name;
  }

  /** Width of s in the current font. */
  stringWidth(s: string | number): number {
    if (!this.#currentFont) throw new Error('No font has been set');
    return (textWidth(this.#currentFont, drawable(this.#currentFont, String(s))) * this.#fontSize) / 1000;
  }

  /** Text with its baseline starting at (x, y). */
  text(x: number, y: number, txt: string | number): void {
    if (!this.#currentFont) throw new Error('No font has been set');
    this.#emitText(String(txt), x, y);
  }

  #emitText(s: string, x: number, y: number): void {
    // Text is drawn in the fill color, unless the text color differs from the
    // fill color FPDF last set.
    const color = this.#colorFlag ? rgbOf(this.#textColor) : rgbOf(this.#state.fill);
    const text = drawable(this.#currentFont!, s);
    if (text !== '') this.#surface.fillText(text, x * this.#k, y * this.#k, this.#currentFont!, this.#fontSizePt, color);
  }

  /**
   * A w-by-h box at the current position, then moves right (ln 0) or to the
   * next line (ln 1). border 1 outlines it; align is 'L', 'C' or 'R'.
   */
  cell(w: number, h = 0, txt: string | number = '', border: 0 | 1 = 0, ln: 0 | 1 | 2 = 0, align = '', fill = false): void {
    if (this.#y + h > this.#pageBreakTrigger && this.#autoPageBreak) {
      const x = this.#x;
      this.addPage();
      this.#x = x;
    }
    if (w === 0) w = this.#w - this.#rightMargin - this.#x;
    if (fill || border === 1) {
      this.rect(this.#x, this.#y, w, h, fill ? (border === 1 ? 'DF' : 'F') : 'D');
    }
    const s = String(txt);
    if (s !== '') {
      if (!this.#currentFont) throw new Error('No font has been set');
      const dx = align === 'R' ? w - this.#cellMargin - this.stringWidth(s)
        : align === 'C' ? (w - this.stringWidth(s)) / 2
          : this.#cellMargin;
      this.#emitText(s, this.#x + dx, this.#y + 0.5 * h + 0.3 * this.#fontSize);
    }
    this.#lastHeight = h;
    if (ln > 0) {
      this.#y += h;
      if (ln === 1) this.#x = this.#leftMargin;
    } else {
      this.#x += w;
    }
  }

  // --- sequences: runs of text with font changes between them -----------------

  drawSequence(x: number, y: number, sequence: Sequence): void {
    for (const item of sequence) {
      if (typeof item === 'string') {
        this.text(x, y, item);
        x += this.stringWidth(item);
      } else {
        this.setFont(item.font, item.style, item.size);
      }
    }
  }

  /** The sequence's width; its font changes take effect. */
  sequenceWidth(sequence: Sequence): number {
    let len = 0;
    for (const item of sequence) {
      if (typeof item === 'string') len += this.stringWidth(item);
      else this.setFont(item.font, item.style, item.size);
    }
    return len;
  }

  centeredSequence(cx: number, y: number, sequence: Sequence): void {
    const len = this.sequenceWidth(sequence);
    this.drawSequence(cx - len / 2, y, sequence);
  }

  centeredText(cx: number, y: number, text: string): void {
    this.centeredSequence(cx, y, [text]);
  }

  /** Text reading upward, centered on (cx, cy). */
  rotatedCenteredText(cx: number, cy: number, text: string): void {
    this.startTransform();
    this.rotate(90, cx, cy);
    this.centeredSequence(cx, cy, [text]);
    this.stopTransform();
  }

  // --- images -----------------------------------------------------------------

  /**
   * Places a picture with its top left at (x, y). With only a width or a
   * height, the other follows the picture's proportions; with neither, it's
   * sized at 96 pixels per inch. A file is read once however often it's used.
   */
  image(file: string | ImageSource, x: number, y: number, w = 0, h = 0): void {
    let image = typeof file === 'string' ? this.#images.get(file) : file;
    if (!image) {
      image = loadImage(file as string);
      this.#images.set(file as string, image);
    }
    if (w === 0 && h === 0) {
      w = -96;
      h = -96;
    }
    if (w < 0) w = (-image.width * 72) / w / this.#k;
    if (h < 0) h = (-image.height * 72) / h / this.#k;
    if (w === 0) w = (h * image.width) / image.height;
    if (h === 0) h = (w * image.height) / image.width;
    const k = this.#k;
    this.#surface.drawImage(image, x * k, y * k, w * k, h * k);
  }

  /** Places a picture as large as fits in the box, keeping its proportions, centered. */
  imageContain(file: string | ImageSource, x: number, y: number, w: number, h: number): void {
    let image = typeof file === 'string' ? this.#images.get(file) : file;
    if (!image) {
      image = loadImage(file as string);
      this.#images.set(file as string, image);
    }
    const scale = Math.min(w / image.width, h / image.height);
    const iw = image.width * scale;
    const ih = image.height * scale;
    const k = this.#k;
    this.#surface.drawImage(image, (x + (w - iw) / 2) * k, (y + (h - ih) / 2) * k, iw * k, ih * k);
  }

  // --- barcodes ---------------------------------------------------------------

  /** A Code 128 barcode w wide and h tall, on a white band reaching a little above and below. */
  horizontalBarcode(x: number, y: number, w: number, h: number, text: string): void {
    const bars = code128(text);
    const scale = w / code128Length(bars);
    const d = 10 * scale;
    this.#whiteBackground(() => this.rect(x, y - d / 2, w, h + d, 'F'));
    x += 10 * scale;
    bars.forEach((width, i) => {
      const barWidth = scale * width;
      if (i % 2 === 0) this.rect(x, y, barWidth, h, 'F');
      x += barWidth;
    });
  }

  /** A Code 128 barcode reading downward. */
  verticalBarcode(x: number, y: number, w: number, h: number, text: string): void {
    const bars = code128(text);
    const scale = h / code128Length(bars);
    const d = 10 * scale;
    this.#whiteBackground(() => this.rect(x - d / 2, y, w + d, h, 'F'));
    y += scale * 10;
    bars.forEach((width, i) => {
      const barWidth = scale * width;
      if (i % 2 === 0) this.rect(x, y, w, barWidth, 'F');
      y += barWidth;
    });
  }

  /**
   * Draws in white, then puts the fill color back without recomputing whether
   * text needs its own color, as DerbyNet's barcode code did. (DerbyNet)
   */
  #whiteBackground(draw: () => void): void {
    const fill = this.#fillColor;
    this.setFillColor(255, 255, 255);
    draw();
    this.#fillColor = fill;
    this.#state.fill = fill;
  }
}
