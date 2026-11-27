import { longDate, parseDate, today } from '../dates.ts';
import type { CalendarDate } from '../dates.ts';
import { truthy } from '../document.ts';
import type { OptionSpecs } from '../document.ts';
import {
  INK, MUTED, barcode, checker, cutGrid, chip, cutBox, fitFont, clipText, initials, lookFor, mark, markWidth, photoBox, pt, px,
  rightText, textColor, tracked, trackedWidth,
} from '../look.ts';
import { RacerDocument } from './racer.ts';
import type { Racer } from './racer.ts';

/** The date an option names, or an error like the one DerbyNet showed. */
export function issueDate(text: unknown, timezone: string): CalendarDate {
  const d = parseDate(String(text ?? ''), timezone);
  if (!d) throw new Error(`Failed to parse time string (${String(text)})`);
  return d;
}

/** A wallet card's size: 3⅜ × 2⅛ inches. */
export const CARD_W = 3.375;
export const CARD_H = 2.125;

/**
 * A wallet-sized racing license: the racer's photo (or initials), name,
 * group and car number in the club's colour, and a barcode for check-in.
 * Eight to a page, edge to edge, so one cut serves two cards.
 */
export class DriversLicenseDocument extends RacerDocument {
  readonly name = "Driver's License";

  availableOptions(): OptionSpecs {
    return {
      use_photo: { type: 'bool', desc: "Include racer's photo", default: true },
      use_barcode: { type: 'bool', desc: 'Include barcode', default: true },
      date_of_issue: { type: 'string', desc: 'Date of Issue', default: longDate(today(this.ctx.timezone)) },
    };
  }

  start(): void {
    this.initializePdf('P', 'Letter');
    this.initializeLayout(CARD_W, CARD_H);
    cutGrid(this.layout, this.pdf, CARD_W, CARD_H, 2, 4);
  }

  async drawOneAt(x: number, y: number, racer: Racer): Promise<void> {
    const pdf = this.pdf;
    const look = lookFor(this.ctx.settings);
    const issued = issueDate(this.option('date_of_issue'), this.ctx.timezone);
    const at = (h: number, v: number): [number, number] => [x + px(h), y + px(v)];
    const right = x + px(310);

    cutBox(pdf, x, y, CARD_W, CARD_H);
    checker(pdf, x, y, CARD_W, px(8), px(4));

    // Header: the event and year, and "Racing license" in the club's colour
    pdf.setFont('Display', '', pt(13));
    textColor(pdf, INK);
    tracked(pdf, ...at(14, 28), `${look.event} ${issued.year}`.toUpperCase(), 0.08, pt(13));
    textColor(pdf, look.accent);
    const title = 'RACING LICENSE';
    tracked(pdf, right - trackedWidth(pdf, title, 0.08, pt(13)), y + px(28), title, 0.08, pt(13));

    let nameX = x + px(14);
    if (truthy(this.option('use_photo'))) {
      photoBox(pdf, ...at(14, 40), px(78), px(96),
        racer.imagefile ? this.ctx.photoPath(racer.imagefile) : null, initials(racer.firstname, racer.lastname));
      nameX = x + px(104);
    }

    // The car number, as large as fits
    textColor(pdf, look.accent);
    const car = String(racer.carnumber);
    fitFont(pdf, 'Display', 'B', pt(60), 24, car, px(110));
    const carW = pdf.stringWidth(car);
    pdf.text(right - carW, y + px(121), car);

    const nameW = right - carW - px(12) - nameX;
    pdf.setFont('Inter', '', pt(12));
    textColor(pdf, MUTED);
    pdf.text(nameX, y + px(52), clipText(pdf, racer.firstname, nameW));
    const last = racer.lastname.toUpperCase();
    fitFont(pdf, 'Display', '', pt(24), 11, last, nameW);
    textColor(pdf, INK);
    pdf.text(nameX, y + px(76), clipText(pdf, last, nameW));
    if (await this.useGroups() && racer.class) chip(pdf, look, nameX, y + px(85), racer.class, pt(12));

    if (truthy(this.option('use_barcode')) && racer.barcode) {
      barcode(pdf, ...at(14, 170), px(125), px(22), racer.barcode);
    }
    pdf.setFont('Inter', '', pt(12));
    textColor(pdf, MUTED);
    rightText(pdf, right, y + px(174), `Issued ${longDate(issued)}`);
    mark(pdf, right - markWidth(pdf), y + px(192));
  }
}
