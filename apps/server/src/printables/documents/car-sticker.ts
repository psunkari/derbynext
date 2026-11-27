import { MAX_BLANKS, truthy } from '../document.ts';
import type { OptionSpecs } from '../document.ts';
import { INK, MUTED, checker, clipText, cutBox, cutGrid, fitFont, lookFor, pt, px, stroke, textColor, centerText } from '../look.ts';
import { RacerDocument } from './racer.ts';
import type { Racer } from './racer.ts';

interface Sheet {
  width: number;
  height: number;
  /** Labels show the number, name and group; dots only the number. */
  dot: boolean;
  /** Plain paper is cut by hand, along a shared grid; label sheets peel. */
  plain: boolean;
  /** Places the labels on the page. */
  place(doc: CarStickerDocument): void;
}

const LABEL_W = 1.75;
const LABEL_H = px(63);
const DOT_CELL = px(88);

const SHEETS: Record<string, Sheet> = {
  plain: { width: LABEL_W, height: LABEL_H, dot: false, plain: true, place: (d) => d.grid(4, 15) },
  'plain-dots': { width: DOT_CELL, height: DOT_CELL, dot: true, plain: true, place: (d) => d.grid(8, 11) },
  'avery-5195': { width: 1.75, height: 0.66, dot: false, plain: false, place: (d) => d.spread(0.3, 0.55) },
  'avery-5167': { width: 1.75, height: 0.5, dot: false, plain: false, place: (d) => d.spread(0.3, 0.5) },
  'avery-5408': { width: 0.75, height: 0.75, dot: true, plain: false, place: (d) => d.raw(0.6, 0.3, 0.13, 0.06, 4, 24) },
  pup: { width: 0.5, height: 0.5, dot: true, plain: false, place: (d) => d.raw(0.45, 0.48, 0.14, 0.1, 12, 204) },
};

/** Stickers for the cars: name labels or number dots, on plain paper or a sheet of labels. */
export class CarStickerDocument extends RacerDocument {
  readonly name = 'Car Stickers';
  #sheet!: Sheet;
  #skip = 0;
  #outline = false;
  #showClass = false;
  #showRank = false;

  availableOptions(): OptionSpecs {
    return {
      sheet: {
        type: 'radio', desc: 'What kind',
        values: [
          { value: 'plain', desc: 'Name labels on plain paper' },
          { value: 'plain-dots', desc: 'Number dots on plain paper' },
          { value: 'avery-5195', desc: 'Avery 5195' },
          { value: 'avery-5167', desc: 'Avery 5167' },
          { value: 'avery-5408', desc: 'Avery 5408' },
          { value: 'pup', desc: 'Garage Sale Pup 1/2-inch round' },
        ],
        default: 'plain',
      },
      skip: { type: 'int', desc: 'Leave this many labels blank, for printing on a partially-used sheet.', default: 0 },
      outline: { type: 'bool', desc: 'Draw outline around each label (plain paper always has cut lines).', default: false },
      show_class: { type: 'bool', desc: 'Include ' + this.ctx.settings.labels().group.singular.toLowerCase(), default: true },
      show_rank: {
        type: 'bool', desc: 'Include ' + this.ctx.settings.labels().subgroup.singular.toLowerCase(),
        default: this.ctx.settings.boolean('use-subgroups'),
      },
    };
  }

  start(): void {
    const sheetName = this.option('sheet');
    const sheet = typeof sheetName === 'string' ? SHEETS[sheetName] : undefined;
    if (!sheet) throw new Error('Choose a kind of label sheet');
    this.#sheet = sheet;
    this.#skip = Math.min(MAX_BLANKS, Math.max(0, Math.trunc(Number(this.option('skip')) || 0)));
    this.#outline = sheet.plain || truthy(this.option('outline'));
    this.#showClass = !sheet.dot && truthy(this.option('show_class'));
    this.#showRank = !sheet.dot && truthy(this.option('show_rank'));
    this.initializePdf('P', sheetName === 'avery-5408' ? [4, 6] : 'Letter');
    this.initializeLayout(sheet.width, sheet.height);
    sheet.place(this);
  }

  grid(cols: number, rows: number): void {
    cutGrid(this.layout, this.pdf, this.#sheet.width, this.#sheet.height, cols, rows);
  }

  spread(gap: number, top: number): void {
    this.layout.setHorizontalGap(gap);
    this.layout.setTopMargin(top);
  }

  raw(top: number, left: number, hGap: number, vGap: number, perRow: number, perPage: number): void {
    this.layout.setRawParameters(top, left, hGap, vGap, perRow, perPage);
  }

  #drawOutline(x: number, y: number): void {
    const sheet = this.#sheet;
    if (sheet.plain || !sheet.dot) {
      cutBox(this.pdf, x, y, sheet.width, sheet.height);
    } else {
      const r = sheet.width / 2;
      cutBox(this.pdf, x, y, 0, 0);
      this.pdf.circle(x + r, y + r, r, 'D');
    }
  }

  drawOneAt(x: number, y: number, racer: Racer): void {
    for (; this.#skip > 0; --this.#skip) {
      if (this.#outline) this.#drawOutline(x, y);
      ({ x, y } = this.layout.nextTopLeft());
    }
    if (this.#outline) this.#drawOutline(x, y);
    if (this.#sheet.dot) this.#dot(x, y, racer);
    else this.#label(x, y, racer);
  }

  /** A name label: a checkered sliver, the number in the club's colour, then the name and group. */
  #label(x: number, y: number, racer: Racer): void {
    const pdf = this.pdf;
    const { width, height } = this.#sheet;
    const s = height / LABEL_H;
    const u = (n: number): number => px(n) * s;
    const mid = y + height / 2;
    checker(pdf, x + u(10), y + u(10), u(8), height - u(20), u(4));

    const car = String(racer.carnumber);
    fitFont(pdf, 'Display', 'B', pt(34) * s, 12, car, px(70));
    textColor(pdf, lookFor(this.ctx.settings).accent);
    pdf.text(x + u(26), mid + u(12), car);
    const textX = x + u(26) + pdf.stringWidth(car) + u(8);
    const textW = x + width - u(8) - textX;
    if (textW <= 0) return;

    const last = racer.lastname.toUpperCase();
    fitFont(pdf, 'Display', '', pt(15) * s, 7, last, textW);
    textColor(pdf, INK);
    pdf.text(textX, mid - u(3), clipText(pdf, last, textW));
    const category = [this.#showClass ? racer.class : '', this.#showRank ? racer.rank : ''].filter((t) => t);
    const line = [racer.firstname, [...new Set(category)].join(' / ')].filter((t) => t).join(' · ');
    pdf.setFont('Inter', '', pt(12) * s);
    textColor(pdf, MUTED);
    pdf.text(textX, mid + u(13), clipText(pdf, line, textW));
  }

  /** A number dot: a ring in the club's colour, the number, and a checkered sliver under it. */
  #dot(x: number, y: number, racer: Racer): void {
    const pdf = this.pdf;
    const sheet = this.#sheet;
    // On plain paper the ring sits in a square cell; on a round label it is the label
    const d = sheet.plain ? px(72) : sheet.width;
    const s = d / px(72);
    const cx = x + sheet.width / 2;
    const cy = y + sheet.height / 2;
    stroke(pdf, lookFor(this.ctx.settings).accent);
    pdf.setLineWidth(px(3) * s);
    pdf.circle(cx, cy, d / 2 - px(1.5) * s, 'D');
    const car = String(racer.carnumber);
    fitFont(pdf, 'Display', 'B', pt(30) * s, 6, car, d - px(16) * s);
    textColor(pdf, INK);
    centerText(pdf, cx, cy + px(7) * s, car);
    checker(pdf, cx - px(13) * s, cy + px(12) * s, px(26) * s, px(5) * s, px(2.5) * s);
  }
}
