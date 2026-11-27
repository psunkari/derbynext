import type { OptionSpecs } from '../document.ts';
import {
  CREDIT, INK, MUTED, centerText, checker, clipText, fill, fitFont, lookFor, mark, markWidth, pt, px, roundCorners,
  stroke, textColor, tracked, trackedWidth,
} from '../look.ts';
import { AwardDocument } from './award.ts';
import type { Award } from './award.ts';

/** A certificate for any award: the recipient's name large, the award in the club's colour. */
export class SimpleAwardDocument extends AwardDocument {
  readonly name = 'Simple Award Certificate';

  availableOptions(): OptionSpecs {
    return this.certificateOptions();
  }

  start(): void {
    this.initializePdf('L', 'Letter');
    this.initializeLayout(11, 8.5);
    this.layout.setRawParameters(0, 0, 0, 0, 1, 1);
  }

  drawOneAt(x: number, y: number, award: Award): void {
    const pdf = this.pdf;
    const look = lookFor(this.ctx.settings);
    const at = (v: number): number => y + px(v);

    // The frame, with a checkered band down its left side
    checker(pdf, x + px(40), at(40), px(28), px(736), px(14));
    roundCorners(pdf, x + px(40), at(40), px(976), px(736), px(20));
    stroke(pdf, look.accent);
    pdf.setLineWidth(px(2));
    pdf.roundedRect(x + px(41), at(41), px(974), px(734), px(19), 'D');

    const left = x + px(141);
    const right = x + px(942);
    const width = right - left;
    const cx = (left + right) / 2;

    const title = this.textOption('event_title').toUpperCase();
    if (title) {
      const size = fitFont(pdf, 'Display', '', pt(18), 9, title, width / 1.25);
      textColor(pdf, MUTED);
      tracked(pdf, cx - trackedWidth(pdf, title, 0.2, size) / 2, at(115), title, 0.2, size);
    }

    pdf.setFont('Inter', '', pt(16));
    textColor(pdf, MUTED);
    centerText(pdf, cx, at(178), 'This award goes to');
    const recipient = award.recipient;
    if (recipient) {
      const name = `${recipient.firstname} ${recipient.lastname}`.trim();
      fitFont(pdf, 'Display', '', pt(76), 24, name, width);
      textColor(pdf, INK);
      centerText(pdf, cx, at(252), clipText(pdf, name, width));
      const details = this.details(recipient);
      if (details) {
        pdf.setFont('Inter', '', pt(16));
        textColor(pdf, MUTED);
        centerText(pdf, cx, at(292), clipText(pdf, details, width));
      }
    } else {
      // A line to write the name on
      stroke(pdf, INK);
      pdf.setLineWidth(px(1.5));
      pdf.line(cx - 3, at(252), cx + 3, at(252));
    }

    // The award between two short rules, in the club's colour
    const awardName = award.awardname.toUpperCase();
    fitFont(pdf, 'Display', 'B', pt(64), 24, awardName, width - px(168));
    const awardW = Math.min(pdf.stringWidth(awardName), width - px(168));
    textColor(pdf, look.accent);
    centerText(pdf, cx, at(392), clipText(pdf, awardName, width - px(168)));
    fill(pdf, look.accent);
    pdf.rect(cx - awardW / 2 - px(84), at(365), px(64), px(2), 'F');
    pdf.rect(cx + awardW / 2 + px(20), at(365), px(64), px(2), 'F');

    // Signatures either side, the date and credit between
    const colW = (width - px(96)) / 3;
    this.#signature(left, at(704), colW, this.textOption('signatory1'));
    this.#signature(right - colW, at(704), colW, this.textOption('signatory2'));
    pdf.setFont('Inter', '', pt(13));
    textColor(pdf, MUTED);
    const date = this.textOption('date');
    if (date) centerText(pdf, cx, at(698), clipText(pdf, date, colW));
    mark(pdf, cx - markWidth(pdf, CREDIT) / 2, at(722), CREDIT);
  }

  #signature(x: number, y: number, w: number, who: string): void {
    if (!who) return;
    const pdf = this.pdf;
    stroke(pdf, INK);
    pdf.setLineWidth(px(1.5));
    pdf.line(x, y, x + w, y);
    pdf.setFont('Inter', '', pt(13));
    textColor(pdf, MUTED);
    pdf.text(x, y + px(22), clipText(pdf, who, w));
  }
}
