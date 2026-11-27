// The fonts printables use, as files in website/fonts (zlib-compressed
// TrueType). Helvetica and Times are Liberation Sans and Liberation Serif:
// the same widths as Adobe's, so layouts land where they always did, but with
// accented and other letters too (Liberation is under the SIL Open Font
// License; see website/fonts/LIBERATION-LICENSE.txt).

import { inflateSync } from 'node:zlib';
import { websiteFiles } from '../http/static-files.ts';
import { plainLetter } from './plain-letters.ts';
import type { FontName } from './surface.ts';
import { TrueTypeMetrics } from './ttf.ts';

export const FONT_FILES: Readonly<Record<FontName, string>> = {
  helvetica: 'liberationsans-regular.z',
  helveticab: 'liberationsans-bold.z',
  helveticai: 'liberationsans-italic.z',
  helveticabi: 'liberationsans-bolditalic.z',
  times: 'liberationserif-regular.z',
  timesb: 'liberationserif-bold.z',
  timesi: 'liberationserif-italic.z',
  timesbi: 'liberationserif-bolditalic.z',
  // Courier isn't used by any document; Liberation Sans stands in should one ask for it
  courier: 'liberationsans-regular.z',
  courierb: 'liberationsans-bold.z',
  courieri: 'liberationsans-italic.z',
  courierbi: 'liberationsans-bolditalic.z',
  'black-chancery': 'black-chancery.z',
  // The display face: Barlow Condensed Bold and ExtraBold
  display: 'barlowcondensed-bold.z',
  displayb: 'barlowcondensed-extrabold.z',
  inter: 'inter-regular.z',
  interb: 'inter-semibold.z',
};

/** Underline position and thickness, in thousandths of the font size. */
export const UNDERLINE: Readonly<Record<FontName, { up: number; ut: number }>> = Object.fromEntries(
  (Object.keys(FONT_FILES) as FontName[]).map((f) => [f, f === 'black-chancery' ? { up: -278, ut: 25 } : { up: -100, ut: 50 }]),
) as Record<FontName, { up: number; ut: number }>;

const fileCache = new Map<string, Buffer>();
const metricsCache = new Map<string, TrueTypeMetrics>();

/** The font's TrueType file. */
export function fontData(font: FontName): Buffer {
  const name = FONT_FILES[font];
  let data = fileCache.get(name);
  if (!data) {
    const file = websiteFiles().get(`fonts/${name}`);
    if (!file) throw new Error(`Can't find the font file fonts/${name}`);
    data = inflateSync(file.body);
    fileCache.set(name, data);
  }
  return data;
}

export function fontMetrics(font: FontName): TrueTypeMetrics {
  const name = FONT_FILES[font];
  let metrics = metricsCache.get(name);
  if (!metrics) {
    metrics = new TrueTypeMetrics(fontData(font));
    metricsCache.set(name, metrics);
  }
  return metrics;
}

/**
 * The text as this font can draw it: a character it lacks becomes its plain
 * letter ("Ł" → "L") if the font has that, otherwise "?".
 */
export function drawable(font: FontName, text: string): string {
  const m = fontMetrics(font);
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (m.has(cp) || cp < 0x20) { out += ch; continue; }
    if (/[‍︀-️]/u.test(ch)) continue;  // joiners and emoji variation marks
    const plain = plainLetter(ch);
    out += plain !== '' && [...plain].every((c) => m.has(c.codePointAt(0)!)) ? plain : '?';
  }
  return out;
}

/** The font's PostScript name, as PDF readers report it. */
export function postscriptName(font: FontName): string {
  return fontMetrics(font).postscriptName;
}

/** Width of the text in the font, in thousandths of the font size. */
export function textWidth(font: FontName, text: string): number {
  const m = fontMetrics(font);
  let w = 0;
  for (const ch of text) w += m.width(ch.codePointAt(0)!);
  return w;
}
