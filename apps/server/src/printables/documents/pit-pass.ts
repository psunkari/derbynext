import { longDate, today } from '../dates.ts';
import type { OptionSpecs } from '../document.ts';
import {
  CUT_LINE, INK, MUTED, WHITE, centerText, checker, clipText, cutBox, cutGrid, fill, fitFont, initials, lookFor, mark,
  markWidth, photoBox, pt, px, rightText, stroke, textColor, tracked, trackedWidth,
} from '../look.ts';
import { RacerDocument } from './racer.ts';
import type { Racer } from './racer.ts';

/** The pass's size as designed (3½ × 4⅝ inches, four to a page). */
const W = 3.5;
const H = 4.625;

/**
 * A pit pass to wear: "All access" over the racer's photo and name, with
 * a band in the club's colour carrying the group, unit, date and car number.
 */
export class PitPassDocument extends RacerDocument {
  readonly name = 'Pit Pass';
  #w = W;
  #h = H;

  availableOptions(): OptionSpecs {
    return {
      layout: {
        type: 'radio', desc: 'Medium',
        values: [{ value: '4-up', desc: '8-1/2 x 11, 4-up' }, { value: '4x6', desc: '4x6' }],
        default: '4-up',
      },
      unit: { type: 'string', desc: 'Unit, beside the group (e.g. Pack 153)', default: '' },
      date: { type: 'string', desc: 'Date', default: longDate(today(this.ctx.timezone)) },
    };
  }

  start(): void {
    if (this.option('layout') === '4x6') {
      this.initializePdf('P', [4, 6]);
      [this.#w, this.#h] = [4, 6];
      this.initializeLayout(4, 6);
      this.layout.setRawParameters(0, 0, 0, 0, 1, 1);
    } else {
      this.initializePdf('P', 'Letter');
      this.initializeLayout(W, H);
      cutGrid(this.layout, this.pdf, W, H, 2, 2);
    }
  }

  async drawOneAt(x: number, y: number, racer: Racer): Promise<void> {
    const pdf = this.pdf;
    const look = lookFor(this.ctx.settings);
    // A 4×6 pass is the design scaled to the paper's width, the band kept at the bottom
    const s = this.#w / W;
    const u = (n: number): number => px(n) * s;
    const f = (n: number): number => pt(n) * s;
    const cx = x + this.#w / 2;

    if (this.#w === W) cutBox(pdf, x, y, this.#w, this.#h);
    checker(pdf, x, y, this.#w, u(10), u(5));

    // The slot to punch for a lanyard
    stroke(pdf, CUT_LINE);
    pdf.setLineWidth(u(1.5));
    pdf.roundedRect(cx - u(36), y + u(24), u(72), u(12), u(6), 'D');

    pdf.setFont('Display', '', f(14));
    textColor(pdf, look.accent);
    const access = 'ALL ACCESS';
    tracked(pdf, cx - trackedWidth(pdf, access, 0.18, f(14)) / 2, y + u(63), access, 0.18, f(14));
    pdf.setFont('Display', 'B', f(46));
    textColor(pdf, INK);
    const title = 'PIT PASS';
    tracked(pdf, cx - trackedWidth(pdf, title, 0.02, f(46)) / 2, y + u(103), title, 0.02, f(46));

    photoBox(pdf, cx - u(75), y + u(125), u(150), u(150),
      racer.imagefile ? this.ctx.photoPath(racer.imagefile) : null, initials(racer.firstname, racer.lastname));

    const nameW = this.#w - u(36);
    pdf.setFont('Inter', '', f(13));
    textColor(pdf, MUTED);
    centerText(pdf, cx, y + u(296), clipText(pdf, racer.firstname, nameW));
    const last = racer.lastname.toUpperCase();
    fitFont(pdf, 'Display', '', f(28), 12, last, nameW);
    textColor(pdf, INK);
    centerText(pdf, cx, y + u(329), clipText(pdf, last, nameW));

    // The band, and the mark just above it
    const band = y + this.#h - u(63);
    pdf.setFont('Inter', '', pt(12));
    mark(pdf, x + this.#w - u(18) - markWidth(pdf), band - u(10));
    fill(pdf, look.accent);
    pdf.rect(x, band, this.#w, this.#h - (band - y), 'F');
    textColor(pdf, WHITE);
    const car = String(racer.carnumber);
    pdf.setFont('Display', 'B', f(48));
    const carW = pdf.stringWidth(car);
    rightText(pdf, x + this.#w - u(18), band + u(48), car);
    const textW = this.#w - u(36) - carW - u(12);
    const unit = this.textOption('unit');
    const group = [await this.useGroups() ? racer.class : '', unit].filter((t) => t).join(' · ');
    pdf.setFont('Inter', 'B', f(12));
    if (group) pdf.text(x + u(18), band + u(27), clipText(pdf, group, textW));
    pdf.setFont('Inter', '', f(12));
    const date = this.textOption('date');
    if (date) pdf.text(x + u(18), band + (group ? u(44) : u(36)), clipText(pdf, date, textW));
  }
}
