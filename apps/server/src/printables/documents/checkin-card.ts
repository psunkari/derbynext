import { familyCodesOn } from '../../domain/families.ts';
import { truthy } from '../document.ts';
import type { OptionSpecs } from '../document.ts';
import {
  INK, MUTED, barcode, checker, clipText, cutBox, cutGrid, fitFont, lookFor, mark, pt, px, qr, rightText, textColor, tracked,
} from '../look.ts';
import { RacerDocument } from './racer.ts';
import type { Racer } from './racer.ts';

const W = 3.5;
const H = px(172);

/**
 * A card to bring to check-in: the racer's name and group, the car number
 * in the club's colour, a barcode to scan, and the family's code for the
 * sign-up page (with a QR link to it when the club has fixed the server's
 * address). Blank cards (walk-ins) have only a number.
 */
export class CheckInCardDocument extends RacerDocument {
  readonly name = 'Check-In Card';

  availableOptions(): OptionSpecs {
    // Only for a race that uses family codes (the Families page turns them on)
    if (!familyCodesOn(this.ctx.settings)) return {};
    return {
      family_code: { type: 'bool', desc: 'Include the family code for the sign-up page', default: true },
    };
  }

  start(): void {
    this.initializePdf('P', 'Letter');
    this.initializeLayout(W, H);
    cutGrid(this.layout, this.pdf, W, H, 2, 5);
  }

  async drawOneAt(x: number, y: number, racer: Racer): Promise<void> {
    const pdf = this.pdf;
    const look = lookFor(this.ctx.settings);
    const right = x + W - px(16);
    cutBox(pdf, x, y, W, H);

    checker(pdf, x + px(16), y + px(14), px(24), px(12), px(6));
    pdf.setFont('Display', '', pt(13));
    textColor(pdf, INK);
    tracked(pdf, x + px(48), y + px(24.5), 'CHECK-IN', 0.08, pt(13));

    textColor(pdf, look.accent);
    const car = String(racer.carnumber);
    fitFont(pdf, 'Display', 'B', pt(56), 24, car, px(120));
    const carW = pdf.stringWidth(car);
    rightText(pdf, right, y + px(56), car);

    const left = x + px(16);
    const nameW = right - carW - px(14) - left;
    const walkIn = racer.racerid === 0;
    pdf.setFont('Inter', '', pt(12));
    textColor(pdf, MUTED);
    const first = walkIn ? 'Walk-in' : racer.firstname;
    pdf.text(left, y + px(46), clipText(pdf, first, nameW));
    if (!walkIn && await this.useGroups() && racer.class) {
      const after = left + pdf.stringWidth(first + ' ');
      pdf.setFont('Inter', 'B', pt(12));
      textColor(pdf, look.accent);
      if (after < left + nameW) pdf.text(after, y + px(46), clipText(pdf, racer.class, left + nameW - after));
    }
    if (racer.lastname) {
      const last = racer.lastname.toUpperCase();
      fitFont(pdf, 'Display', '', pt(24), 11, last, nameW);
      textColor(pdf, INK);
      pdf.text(left, y + px(74), clipText(pdf, last, nameW));
    }

    if (racer.barcode) barcode(pdf, left, y + px(112), px(170), px(26), racer.barcode);
    mark(pdf, left, y + px(156));
    if (!walkIn && familyCodesOn(this.ctx.settings) && truthy(this.option('family_code'))) await this.#family(right, y, racer.racerid);
  }

  /** Bottom right: the family code, under a QR code of the sign-up link when there is one. */
  async #family(right: number, y: number, racerid: number): Promise<void> {
    const pdf = this.pdf;
    const { code, url } = await this.ctx.familyLink(racerid);
    if (url) {
      const size = px(58);
      qr(pdf, right - size + px(4), y + px(80), size, url);
      pdf.setFont('Inter', '', pt(10));
      textColor(pdf, MUTED);
      rightText(pdf, right, y + px(152), 'Family code');
      pdf.setFont('Inter', 'B', pt(10));
      textColor(pdf, INK);
      rightText(pdf, right, y + px(164), code);
      return;
    }
    pdf.setFont('Inter', '', pt(10));
    textColor(pdf, MUTED);
    rightText(pdf, right, y + px(132), 'Family code');
    pdf.setFont('Display', 'B', pt(22));
    textColor(pdf, INK);
    rightText(pdf, right, y + px(156), code);
  }
}
