// The printables' look: one accent colour (the club's), bold condensed names
// and numbers, small Inter text, a little checkered strip, and DerbyNext's
// grey corner mark. Shapes and sizes are in inches, like the documents.

import type { ImageSource } from './surface.ts';
import type { Settings } from '../db/settings.ts';
import type { PrintCanvas } from './canvas.ts';
import type { DocumentLayout } from './layout.ts';
import { qrCode } from './qr.ts';
import type { PathCommand } from './surface.ts';

export type Rgb255 = readonly [number, number, number];

export const INK: Rgb255 = [17, 24, 39];
export const MUTED: Rgb255 = [75, 85, 99];
export const MARK_GREY: Rgb255 = [107, 114, 128];
export const CUT_LINE: Rgb255 = [156, 163, 175];
export const PHOTO_BG: Rgb255 = [243, 244, 246];
export const PLACEHOLDER: Rgb255 = [156, 163, 175];
export const WHITE: Rgb255 = [255, 255, 255];

/** Each club's colour (from Plan the Race), and a light tint of it for chips. */
const CLUB_COLORS: Readonly<Record<string, { accent: Rgb255; tint: Rgb255 }>> = {
  'cub-scouts': { accent: [29, 78, 216], tint: [232, 238, 252] },
  awana: { accent: [220, 38, 38], tint: [253, 236, 236] },
  'royal-rangers': { accent: [4, 120, 87], tint: [230, 244, 239] },
  'scouts-canada': { accent: [124, 58, 237], tint: [241, 235, 253] },
};

export interface Look {
  accent: Rgb255;
  tint: Rgb255;
  /** What the club calls the event, e.g. "Pinewood Derby" */
  event: string;
}

export function lookFor(settings: Settings): Look {
  const club = settings.string('derbynext-club', 'cub-scouts');
  const colors = CLUB_COLORS[club] ?? CLUB_COLORS['cub-scouts']!;
  return { ...colors, event: settings.string('derbynext-event', 'Pinewood Derby') };
}

export function fill(pdf: PrintCanvas, c: Rgb255): void { pdf.setFillColor(c[0], c[1], c[2]); }
export function stroke(pdf: PrintCanvas, c: Rgb255): void { pdf.setDrawColor(c[0], c[1], c[2]); }
export function textColor(pdf: PrintCanvas, c: Rgb255): void { pdf.setTextColor(c[0], c[1], c[2]); }

/** The checkered strip: squares of side cell, starting dark at the top left. */
export function checker(pdf: PrintCanvas, x: number, y: number, w: number, h: number, cell: number): void {
  fill(pdf, INK);
  const rows = Math.ceil(h / cell - 1e-6);
  const cols = Math.ceil(w / cell - 1e-6);
  for (let r = 0; r < rows; r++) {
    for (let c = r % 2; c < cols; c += 2) {
      pdf.rect(x + c * cell, y + r * cell, Math.min(cell, w - c * cell), Math.min(cell, h - r * cell), 'F');
    }
  }
}

/** A cut-line box: thin grey, square corners. */
export function cutBox(pdf: PrintCanvas, x: number, y: number, w: number, h: number): void {
  stroke(pdf, CUT_LINE);
  pdf.setLineWidth(0.75 / 72);
  pdf.rect(x, y, w, h, 'D');
}

/** Sets the font at the largest size up to max (and not under min) at which text fits in width. */
export function fitFont(pdf: PrintCanvas, family: string, style: string, max: number, min: number, text: string, width: number): number {
  let size = max;
  pdf.setFont(family, style, size);
  while (size > min && pdf.stringWidth(text) > width) {
    size -= 0.5;
    pdf.setFont(family, style, size);
  }
  return size;
}

/** Text that is still too wide at the smallest size loses letters from the end, with an ellipsis. */
export function clipText(pdf: PrintCanvas, text: string, width: number): string {
  if (pdf.stringWidth(text) <= width) return text;
  let t = text;
  while (t.length > 1 && pdf.stringWidth(t + '…') > width) t = t.slice(0, -1);
  return t + '…';
}

/** A rounded chip of tint holding text in the accent colour; returns its width. */
export function chip(pdf: PrintCanvas, look: Look, x: number, y: number, text: string, size = 8): number {
  pdf.setFont('Inter', 'B', size);
  const pad = 0.07;
  const w = pdf.stringWidth(text) + 2 * pad;
  const h = (size / 72) * 1.55;
  fill(pdf, look.tint);
  pdf.roundedRect(x, y, w, h, h / 2, 'F');
  textColor(pdf, look.accent);
  pdf.text(x + pad, y + h * 0.69, text);
  return w;
}

/** Initials for a racer with no photo. */
export function initials(first: string, last: string): string {
  return ([...first.trim()][0] ?? '') + ([...last.trim()][0] ?? '');
}

/** A rounded light box with the photo in it, or the racer's initials. */
export function photoBox(pdf: PrintCanvas, x: number, y: number, w: number, h: number, photo: string | ImageSource | null, letters: string): void {
  fill(pdf, PHOTO_BG);
  pdf.roundedRect(x, y, w, h, Math.min(w, h) * 0.1, 'F');
  if (photo) {
    try {
      pdf.imageContain(photo, x, y, w, h);
      return;
    } catch {
      // An unreadable picture: the initials stand in
    }
  }
  if (letters.trim() === '') return;
  const size = Math.min(w, h) * 72 * 0.34;
  pdf.setFont('Display', '', size);
  textColor(pdf, PLACEHOLDER);
  pdf.text(x + (w - pdf.stringWidth(letters)) / 2, y + h / 2 + (size / 72) * 0.36, letters);
}

// The DerbyNext logo (website/img/derbynext-logo.svg) on its 64-unit grid
const CAR: readonly (readonly [string, ...number[]])[] = [
  ['M', 14, 14], ['L', 25, 14], ['Q', 27, 14, 29, 15], ['L', 51, 29], ['C', 54, 31, 55, 34, 54, 38],
  ['Q', 53, 44, 48, 44], ['L', 14, 44], ['Q', 12, 44, 12, 42], ['L', 12, 16], ['Q', 12, 14, 14, 14], ['Z'],
];
const WINDOW: readonly (readonly [string, ...number[]])[] = [
  ['M', 21, 22], ['L', 25, 22], ['L', 40, 31], ['Q', 42, 33, 40, 36], ['L', 21, 36], ['Z'],
];

/** An SVG-style path (M, L, Q, C, Z on the 64 grid) scaled to size s at (x, y), with Q made cubic. */
function logoPath(cmds: readonly (readonly [string, ...number[]])[], x: number, y: number, s: number): PathCommand[] {
  const u = (n: number) => (n / 64) * s;
  let cx = 0;
  let cy = 0;
  const out: PathCommand[] = [];
  for (const [op, ...a] of cmds) {
    if (op === 'M' || op === 'L') {
      [cx, cy] = [a[0]!, a[1]!];
      out.push([op, x + u(cx), y + u(cy)]);
    } else if (op === 'Q') {
      const [qx, qy, ex, ey] = a as [number, number, number, number];
      const c1 = [cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy)];
      const c2 = [ex + (2 / 3) * (qx - ex), ey + (2 / 3) * (qy - ey)];
      out.push(['C', x + u(c1[0]!), y + u(c1[1]!), x + u(c2[0]!), y + u(c2[1]!), x + u(ex), y + u(ey)]);
      [cx, cy] = [ex, ey];
    } else if (op === 'C') {
      out.push(['C', x + u(a[0]!), y + u(a[1]!), x + u(a[2]!), y + u(a[3]!), x + u(a[4]!), y + u(a[5]!)]);
      [cx, cy] = [a[4]!, a[5]!];
    } else {
      out.push(['Z']);
    }
  }
  return out;
}

/** The DerbyNext logo, all grey, s inches square. */
export function logo(pdf: PrintCanvas, x: number, y: number, s: number): void {
  fill(pdf, MARK_GREY);
  pdf.roundedRect(x, y, s, s, (15 / 64) * s, 'F');
  fill(pdf, WHITE);
  pdf.shape(logoPath(CAR, x, y, s), 'F');
  fill(pdf, MARK_GREY);
  pdf.shape(logoPath(WINDOW, x, y, s), 'F');
  fill(pdf, [229, 231, 235]);
  stroke(pdf, MARK_GREY);
  pdf.setLineWidth((2 / 64) * s);
  pdf.circle(x + (22 / 64) * s, y + (46 / 64) * s, (7.5 / 64) * s, 'DF');
  pdf.circle(x + (44 / 64) * s, y + (46 / 64) * s, (7.5 / 64) * s, 'DF');
}

const MARK_SIZE = 9; // points
const LOGO = 0.13; // inches

/** The mark's width: the logo, a gap, and "DerbyNext". */
export function markWidth(pdf: PrintCanvas, lead = ''): number {
  pdf.setFont('Inter', '', MARK_SIZE);
  const leadW = lead ? pdf.stringWidth(lead + ' ') : 0;
  pdf.setFont('Display', '', MARK_SIZE + 1);
  return LOGO + 0.05 + leadW + pdf.stringWidth('DerbyNext');
}

/**
 * DerbyNext's mark with its baseline at y, starting at x: the grey logo and
 * name, after lead words if given ("Timed and scored with").
 */
export function mark(pdf: PrintCanvas, x: number, y: number, lead = ''): void {
  logo(pdf, x, y - LOGO + 0.015, LOGO);
  let tx = x + LOGO + 0.05;
  textColor(pdf, MARK_GREY);
  if (lead) {
    pdf.setFont('Inter', '', MARK_SIZE);
    pdf.text(tx, y, lead + ' ');
    tx += pdf.stringWidth(lead + ' ');
  }
  pdf.setFont('Display', '', MARK_SIZE + 1);
  pdf.text(tx, y, 'DerbyNext');
}

/** A Code 128 barcode in ink (the canvas draws bars in the fill colour). */
export function barcode(pdf: PrintCanvas, x: number, y: number, w: number, h: number, text: string): void {
  fill(pdf, INK);
  pdf.horizontalBarcode(x, y, w, h, text);
}

/** Designs are drawn at 96 pixels to the inch; this turns their pixels into inches. */
export const px = (n: number): number => n / 96;
/** And their font sizes in pixels into points. */
export const pt = (n: number): number => n * 0.75;

/** Text spaced out by em (a fraction of the font size) between letters, from x; returns its width. */
export function tracked(pdf: PrintCanvas, x: number, y: number, text: string, em: number, size: number): number {
  const gap = (size / 72) * em;
  let at = x;
  for (const ch of text) {
    pdf.text(at, y, ch);
    at += pdf.stringWidth(ch) + gap;
  }
  return Math.max(0, at - x - gap);
}

/** The width tracked() would take. */
export function trackedWidth(pdf: PrintCanvas, text: string, em: number, size: number): number {
  const n = [...text].length;
  return pdf.stringWidth(text) + Math.max(0, n - 1) * (size / 72) * em;
}

/** Text ending at x. */
export function rightText(pdf: PrintCanvas, x: number, y: number, text: string): void {
  pdf.text(x - pdf.stringWidth(text), y, text);
}

/** Text centred on cx. */
export function centerText(pdf: PrintCanvas, cx: number, y: number, text: string): void {
  pdf.text(cx - pdf.stringWidth(text) / 2, y, text);
}

/** A dashed grey line across, for folding. */
export function dashedLine(pdf: PrintCanvas, x1: number, x2: number, y: number): void {
  stroke(pdf, CUT_LINE);
  pdf.setLineWidth(0.75 / 72);
  const dash = 0.05;
  for (let x = x1; x < x2; x += 2 * dash) pdf.line(x, y, Math.min(x + dash, x2), y);
}

/** A tick box, s inches square, outlined in ink. */
export function tickBox(pdf: PrintCanvas, x: number, y: number, s: number): void {
  stroke(pdf, INK);
  pdf.setLineWidth(1.1 / 72);
  pdf.roundedRect(x, y, s, s, s * 0.22, 'D');
}

/** Lays copies out edge to edge, cols × rows of them centred on the page, sharing their cut lines. */
export function cutGrid(layout: DocumentLayout, pdf: PrintCanvas, w: number, h: number, cols: number, rows: number): void {
  layout.setRawParameters((pdf.pageHeight - rows * h) / 2, (pdf.pageWidth - cols * w) / 2, 0, 0, cols, cols * rows);
}

/** The width chip() would take. */
export function chipWidth(pdf: PrintCanvas, text: string, size = 8): number {
  pdf.setFont('Inter', 'B', size);
  return pdf.stringWidth(text) + 0.14;
}

/**
 * White fills over the four corners outside a rounded rectangle, so what
 * was drawn edge to edge inside it (a checkered band) follows its curves.
 */
export function roundCorners(pdf: PrintCanvas, x: number, y: number, w: number, h: number, r: number): void {
  const k = 0.5523 * r;
  fill(pdf, WHITE);
  const corner = (cx: number, cy: number, dx: number, dy: number): void => pdf.shape([
    ['M', cx, cy], ['L', cx + dx * r, cy],
    ['C', cx + dx * (r - k), cy, cx, cy + dy * (r - k), cx, cy + dy * r], ['Z'],
  ], 'F');
  corner(x, y, 1, 1);
  corner(x + w, y, -1, 1);
  corner(x, y + h, 1, -1);
  corner(x + w, y + h, -1, -1);
}

/** Words broken into lines no wider than width, at the current font. */
export function wrap(pdf: PrintCanvas, text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter((w) => w)) {
    const next = line ? `${line} ${word}` : word;
    if (line && pdf.stringWidth(next) > width) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** The credit line's width: "Timed and scored with" and the mark. */
export const CREDIT = 'Timed and scored with';

/** A QR code for text, w inches square including its quiet zone, dark modules in ink. */
export function qr(pdf: PrintCanvas, x: number, y: number, w: number, text: string): void {
  const { modules } = qrCode(text);
  const n = modules.length;
  const cell = w / (n + 4);
  fill(pdf, WHITE);
  pdf.rect(x, y, w, w, 'F');
  fill(pdf, INK);
  for (let r = 0; r < n; r++) {
    // Runs of dark modules in a row as one rectangle each
    for (let c = 0; c < n; c++) {
      if (!modules[r]![c]) continue;
      let end = c;
      while (end + 1 < n && modules[r]![end + 1]) end++;
      pdf.rect(x + (c + 2) * cell, y + (r + 2) * cell, (end - c + 1) * cell, cell, 'F');
      c = end;
    }
  }
}
