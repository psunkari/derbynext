import type { OptionSpecs } from '../document.ts';
import {
  CREDIT, INK, MUTED, centerText, checker, clipText, fill, fitFont, lookFor, mark, markWidth, pt, px, roundCorners,
  stroke, textColor, tracked, trackedWidth, wrap,
} from '../look.ts';
import type { Rgb255 } from '../look.ts';
import type { PathCommand } from '../surface.ts';
import { AwardDocument } from './award.ts';
import type { Award } from './award.ts';

const MEDALS: Record<number, Rgb255> = { 1: [212, 160, 23], 2: [156, 163, 175], 3: [176, 112, 60] };

/** The place an award's name starts with ("2nd Fastest in Lions" is 2nd), or 1. */
export function placeOf(awardname: string): number {
  const m = /^\s*(\d+)(st|nd|rd|th)\b/i.exec(awardname);
  return m ? Number(m[1]) : 1;
}

function ordinal(n: number): string {
  const ends = ['th', 'st', 'nd', 'rd', 'th', 'th', 'th', 'th', 'th', 'th'];
  return n % 100 >= 11 && n % 100 <= 13 ? `${n}th` : `${n}${ends[n % 10]}`;
}

/** A trophy outline (Lucide's "trophy" on its 24 grid), s inches square at (x, y). */
function trophy(x: number, y: number, s: number): PathCommand[][] {
  const u = (n: number): number => (n / 24) * s;
  const P = (px_: number, py: number): [number, number] => [x + u(px_), y + u(py)];
  const C = (a: [number, number], b: [number, number], c: [number, number]): PathCommand => ['C', ...a, ...b, ...c];
  const k = 0.5523;
  return [
    [['M', ...P(8, 21)], ['L', ...P(16, 21)]],
    [['M', ...P(12, 17)], ['L', ...P(12, 21)]],
    // The cup: across the top, down, round the bowl and up
    [['M', ...P(7, 4)], ['L', ...P(17, 4)], ['L', ...P(17, 8)],
      C(P(17, 8 + 5 * k), P(12 + 5 * k, 13), P(12, 13)), C(P(12 - 5 * k, 13), P(7, 8 + 5 * k), P(7, 8)), ['Z']],
    [['M', ...P(17, 5)], ['L', ...P(20, 5)], ['L', ...P(20, 7)], C(P(20, 7 + 3 * k), P(17 + 3 * k, 10), P(17, 10))],
    [['M', ...P(7, 5)], ['L', ...P(4, 5)], ['L', ...P(4, 7)], C(P(4, 7 + 3 * k), P(7 - 3 * k, 10), P(7, 10))],
  ];
}

/**
 * A trophy certificate for the fastest cars: the place in a medal-coloured
 * ring, the award in the club's colour, who drove, and how the car ran.
 */
export class TrophyAwardDocument extends AwardDocument {
  readonly name = 'Trophy Certificate';

  availableOptions(): OptionSpecs {
    return this.certificateOptions();
  }

  start(): void {
    this.initializePdf('L', 'Letter');
    this.initializeLayout(11, 8.5);
    this.layout.setRawParameters(0, 0, 0, 0, 1, 1);
  }

  /** The recipient's average and best times and heats run, from the race chart. */
  async #stats(racerid: number): Promise<[string, string][]> {
    if (!racerid) return [];
    const row = await this.ctx.db.one<{ avg: number | null; best: number | null; n: number }>(
      'SELECT AVG(finishtime) AS avg, MIN(finishtime) AS best, COUNT(*) AS n FROM RaceChart'
      + ' WHERE racerid = :racerid AND finishtime > 0 AND finishtime < 9.99', { racerid });
    if (!row || !row.n) return [];
    if (this.ctx.settings.boolean('use-points')) return [[String(row.n), 'Heats run']];
    return [[`${row.avg!.toFixed(3)} s`, 'Average time'], [`${row.best!.toFixed(3)} s`, 'Best heat'], [String(row.n), 'Heats run']];
  }

  async drawOneAt(x: number, y: number, award: Award): Promise<void> {
    const pdf = this.pdf;
    const look = lookFor(this.ctx.settings);
    const at = (v: number): number => y + px(v);

    // The frame, with a checkered band across its top
    checker(pdf, x + px(40), at(40), px(976), px(28), px(14));
    roundCorners(pdf, x + px(40), at(40), px(976), px(736), px(20));
    stroke(pdf, INK);
    pdf.setLineWidth(px(2));
    pdf.roundedRect(x + px(41), at(41), px(974), px(734), px(19), 'D');

    // The place, in a ring of its medal's colour, over a trophy
    const place = placeOf(award.awardname);
    const ringX = x + px(254);
    stroke(pdf, MEDALS[place] ?? INK);
    pdf.setLineWidth(px(14));
    pdf.circle(ringX, at(387), px(123), 'D');
    textColor(pdf, INK);
    fitFont(pdf, 'Display', 'B', pt(120), 30, String(place), px(200));
    centerText(pdf, ringX, at(412), String(place));
    pdf.setFont('Display', '', pt(28));
    const placeText = `${ordinal(place)} PLACE`.toUpperCase();
    tracked(pdf, ringX - trackedWidth(pdf, placeText, 0.1, pt(28)) / 2, at(450), placeText, 0.1, pt(28));
    stroke(pdf, INK);
    pdf.setLineWidth(px(1.6) * (56 / 24));
    for (const path of trophy(ringX - px(28), at(535), px(56))) pdf.shape(path, 'D');

    // The right column: event, award, driver, stats
    const left = x + px(460);
    const width = px(492);
    let cursor = at(133);
    const title = this.textOption('event_title').toUpperCase();
    if (title) {
      const size = fitFont(pdf, 'Display', '', pt(18), 9, title, width / 1.25);
      textColor(pdf, MUTED);
      tracked(pdf, left, cursor, title, 0.2, size);
    }

    // The award's name in the club's colour, on up to two lines
    let size = pt(72);
    let lines: string[] = [];
    for (; size >= 24; size -= 2) {
      pdf.setFont('Display', 'B', size);
      lines = wrap(pdf, award.awardname.toUpperCase(), width);
      if (lines.length <= 2 && lines.every((l) => pdf.stringWidth(l) <= width)) break;
    }
    textColor(pdf, look.accent);
    cursor += px(28);
    for (const line of lines.slice(0, 2)) {
      cursor += (size / 72) * 0.82;
      pdf.text(left, cursor, clipText(pdf, line, width));
      cursor += (size / 72) * 0.13;
    }

    cursor += px(42);
    pdf.setFont('Inter', '', pt(16));
    textColor(pdf, MUTED);
    pdf.text(left, cursor, 'Driven by');
    const recipient = award.recipient;
    cursor += px(58);
    if (recipient) {
      const name = `${recipient.firstname} ${recipient.lastname}`.trim();
      fitFont(pdf, 'Display', '', pt(64), 20, name, width);
      textColor(pdf, INK);
      pdf.text(left, cursor, clipText(pdf, name, width));
      const details = this.details(recipient);
      if (details) {
        pdf.setFont('Inter', '', pt(16));
        textColor(pdf, MUTED);
        cursor += px(30);
        pdf.text(left, cursor, clipText(pdf, details, width));
      }
    } else {
      stroke(pdf, INK);
      pdf.setLineWidth(px(1.5));
      pdf.line(left, cursor, left + width, cursor);
    }

    const stats = await this.#stats(award.racerid);
    if (stats.length) {
      cursor += px(30);
      const colW = (width - px(32)) / 3;
      stats.forEach(([value, label], i) => {
        const cx = left + i * (colW + px(16));
        fill(pdf, INK);
        pdf.rect(cx, cursor, colW, px(2), 'F');
        pdf.setFont('Display', 'B', pt(34));
        textColor(pdf, INK);
        pdf.text(cx, cursor + px(38), value);
        pdf.setFont('Inter', '', pt(12));
        textColor(pdf, MUTED);
        pdf.text(cx, cursor + px(56), label);
      });
    }

    // Signatures on a row, the date and credit centred under them
    const sigW = (width - px(48)) / 2;
    this.#signature(left, at(662), sigW, this.textOption('signatory1'));
    this.#signature(left + width - sigW, at(662), sigW, this.textOption('signatory2'));
    const mid = left + width / 2;
    pdf.setFont('Inter', '', pt(13));
    textColor(pdf, MUTED);
    const date = this.textOption('date');
    if (date) centerText(pdf, mid, at(710), clipText(pdf, date, width));
    mark(pdf, mid - markWidth(pdf, CREDIT) / 2, at(730), CREDIT);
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
