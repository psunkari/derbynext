import { today } from '../dates.ts';
import type { OptionSpecs } from '../document.ts';
import {
  INK, MUTED, barcode, centerText, checker, chip, chipWidth, clipText, cutBox, cutGrid, dashedLine, fitFont, lookFor,
  mark, markWidth, pt, px, textColor, tracked, trackedWidth,
} from '../look.ts';
import { RacerDocument } from './racer.ts';
import type { Racer } from './racer.ts';

const W = 1.75;
const H = 9.25;

/**
 * Tall car tags, four to a page: the car number large at the top, folded
 * over at the dashed line, with the racer's name reading up the strip and a
 * barcode at the foot.
 */
export class CarTagsDocument extends RacerDocument {
  readonly name = 'Car Tag';

  availableOptions(): OptionSpecs {
    return {};
  }

  start(): void {
    this.initializePdf('P', 'Letter');
    this.initializeLayout(W, H);
    cutGrid(this.layout, this.pdf, W, H, 4, 1);
  }

  async drawOneAt(x: number, y: number, racer: Racer): Promise<void> {
    const pdf = this.pdf;
    const look = lookFor(this.ctx.settings);
    const cx = x + W / 2;
    cutBox(pdf, x, y, W, H);
    checker(pdf, x, y, W, px(10), px(5));

    pdf.setFont('Display', '', pt(13));
    textColor(pdf, MUTED);
    tracked(pdf, cx - trackedWidth(pdf, 'CAR', 0.16, pt(13)) / 2, y + px(39), 'CAR', 0.16, pt(13));
    const car = String(racer.carnumber);
    fitFont(pdf, 'Display', 'B', pt(92), 30, car, W - px(16));
    textColor(pdf, look.accent);
    centerText(pdf, cx, y + px(117), car);
    if (await this.useGroups() && racer.class) {
      pdf.setFont('Inter', 'B', pt(12));
      const label = clipText(pdf, racer.class, W - px(40));
      chip(pdf, look, cx - chipWidth(pdf, label, pt(12)) / 2, y + px(132), label, pt(12));
    }
    const fold = y + px(172);
    dashedLine(pdf, x, x + W, fold);

    // The name and car name, reading up the strip between the fold and the barcode
    const foot = y + H - px(84);
    const middle = (fold + foot) / 2;
    const length = foot - fold - px(36);
    const name = `${racer.firstname} ${racer.lastname}`.trim().toUpperCase();
    const hasCarName = racer.carname.trim() !== '';
    const nameX = cx + (hasCarName ? px(1) : px(12));
    if (name) {
      fitFont(pdf, 'Display', '', pt(34), 12, name, length);
      textColor(pdf, INK);
      pdf.rotatedCenteredText(nameX, middle, clipText(pdf, name, length));
    }
    if (hasCarName) {
      pdf.setFont('Inter', '', pt(13));
      textColor(pdf, MUTED);
      pdf.rotatedCenteredText(nameX + px(20), middle, clipText(pdf, racer.carname, length));
    }

    if (racer.barcode) barcode(pdf, x + px(20), foot, W - px(40), px(30), racer.barcode);
    pdf.setFont('Inter', '', pt(12));
    textColor(pdf, MUTED);
    centerText(pdf, cx, foot + px(46), clipText(pdf, `${look.event} · ${today(this.ctx.timezone).year}`, W - px(16)));
    mark(pdf, cx - markWidth(pdf) / 2, foot + px(64));
  }
}
