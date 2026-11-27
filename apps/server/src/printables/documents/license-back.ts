import type { OptionSpecs } from '../document.ts';
import {
  CUT_LINE, INK, MUTED, PHOTO_BG, checker, cutGrid, clipText, cutBox, fill, fitFont, lookFor, mark, pt, px, stroke, textColor,
  tickBox,
} from '../look.ts';
import { CARD_H, CARD_W } from './license.ts';
import { RacerDocument } from './racer.ts';
import type { Racer } from './racer.ts';

/**
 * The back of the racing license: the car's photo, number and name, and a
 * checklist for car inspection. Each row's two cards swap sides, to line up
 * with the fronts when the sheet is printed on both sides.
 */
export class DriversLicenseBackDocument extends RacerDocument {
  readonly name = "Driver's License Back";

  availableOptions(): OptionSpecs {
    return {};
  }

  start(): void {
    this.initializePdf('P', 'Letter');
    this.initializeLayout(CARD_W, CARD_H);
    cutGrid(this.layout, this.pdf, CARD_W, CARD_H, 2, 4);
  }

  drawOneAt(x: number, y: number, racer: Racer): void {
    const pdf = this.pdf;
    const look = lookFor(this.ctx.settings);
    x = pdf.pageWidth - x - CARD_W;

    cutBox(pdf, x, y, CARD_W, CARD_H);
    checker(pdf, x, y, CARD_W, px(8), px(4));

    // Left column: the car's photo, its number, and the mark
    const left = x + px(14);
    fill(pdf, PHOTO_BG);
    pdf.roundedRect(left, y + px(18), px(120), px(80), px(8), 'F');
    let photo = false;
    if (racer.carphoto) {
      try {
        pdf.imageContain(this.ctx.photoPath(racer.carphoto), left, y + px(18), px(120), px(80));
        photo = true;
      } catch {
        // An unreadable picture: as if there were none
      }
    }
    if (!photo) {
      pdf.setFont('Inter', '', pt(12));
      textColor(pdf, MUTED);
      const w = pdf.stringWidth('Car photo');
      pdf.text(left + (px(120) - w) / 2, y + px(62), 'Car photo');
    }
    textColor(pdf, look.accent);
    fitFont(pdf, 'Display', 'B', pt(40), 16, String(racer.carnumber), px(120));
    pdf.text(left, y + px(134), String(racer.carnumber));
    mark(pdf, left, y + px(188));

    // Right column: whose car, its name, and the inspection
    const col = x + px(148);
    const colW = px(310) - px(148);
    pdf.setFont('Inter', '', pt(12));
    textColor(pdf, MUTED);
    pdf.text(col, y + px(32), clipText(pdf, `${racer.firstname} ${racer.lastname}`.trim(), colW));
    if (racer.carname) {
      fitFont(pdf, 'Display', '', pt(22), 11, racer.carname, colW);
      textColor(pdf, INK);
      pdf.text(col, y + px(56), clipText(pdf, racer.carname, colW));
    }
    pdf.setFont('Inter', '', pt(12));
    textColor(pdf, INK);
    let row = y + px(76);
    for (const check of ['Weight under 5 oz', 'Length and width', 'Official wheels']) {
      tickBox(pdf, col, row, px(12));
      pdf.text(col + px(18), row + px(10.5), check);
      row += px(22);
    }
    textColor(pdf, MUTED);
    pdf.text(col, row + px(10.5), 'Inspector');
    stroke(pdf, CUT_LINE);
    pdf.setLineWidth(0.75 / 72);
    pdf.line(col + pdf.stringWidth('Inspector') + px(6), row + px(12), x + px(310), row + px(12));
  }
}
