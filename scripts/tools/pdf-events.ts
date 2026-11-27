// Lists what a PDF draws, page by page, in the form RecordingSurface records
// (points from the top left): text with its font, size, color and angle;
// filled and stroked shapes by bounding box; images; gradients. Used to
// compare printables made by Node with the ones DerbyNet's PHP made.
//
//   node scripts/tools/pdf-events.ts file.pdf            prints the events
//   node scripts/tools/pdf-events.ts a.pdf b.pdf|b.json  compares two documents
//
// pdf.js comes from PDFJS_DIST (the path of pdfjs-dist/legacy/build/pdf.mjs),
// or the pdfjs-dist package.

import { readFileSync } from 'node:fs';
import { boxOf } from '../../apps/server/src/printables/recording-surface.ts';
import type { Box, DrawEvent, PageEvents } from '../../apps/server/src/printables/recording-surface.ts';

type M = [number, number, number, number, number, number];
const mul = (m: M, n: M): M => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const ap = (m: M, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const scale = (m: M): number => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

interface State {
  ctm: M; fill: string; stroke: string; lineWidth: number; alpha: number;
  font: string; size: number; clip?: Box;
}

/** A matrix operand, given as six numbers or (in newer pdf.js) one array of them. */
function matrixArg(args: unknown[]): M {
  const m = (args.length === 1 ? args[0] : args) as ArrayLike<number>;
  return [m[0]!, m[1]!, m[2]!, m[3]!, m[4]!, m[5]!];
}

/** Font names without a subset tag ("ABCDEF+BlackChancery"). */
function baseFontName(name: string): string {
  return name.replace(/^[A-Z]{6}\+/, '');
}

export async function pdfEvents(data: Uint8Array): Promise<PageEvents[]> {
  const pdfjs = await import(process.env['PDFJS_DIST'] ?? 'pdfjs-dist/legacy/build/pdf.mjs');
  const OPS = pdfjs.OPS as Record<string, number>;
  const doc = await pdfjs.getDocument({ data, verbosity: 0 }).promise;
  const pages: PageEvents[] = [];
  for (let p = 1; p <= doc.numPages; ++p) {
    const page = await doc.getPage(p);
    const [x0, y0, x1, y1] = page.view as number[];
    const width = x1! - x0!;
    const height = y1! - y0!;
    const flip = (x: number, y: number): [number, number] => [x, height - y];
    const flipBox = (b: Box): Box => [b[0], height - b[3], b[2], height - b[1]];
    const ops = await page.getOperatorList();
    const events: DrawEvent[] = [];
    let st: State = { ctm: [1, 0, 0, 1, 0, 0], fill: '#000000', stroke: '#000000', lineWidth: 1, alpha: 1, font: '', size: 0 };
    const stack: State[] = [];
    let tm: M = [1, 0, 0, 1, 0, 0];
    let lm: M = [1, 0, 0, 1, 0, 0];
    let pending: { text: string; at: [number, number]; m: M } | undefined;
    let clipNext = false;
    let fillIsPattern = false;
    const flushText = (): void => {
      if (pending && pending.text !== '') {
        const [x, y] = flip(...pending.at);
        events.push({
          kind: 'text', text: pending.text, x, y, size: st.size * scale(pending.m), font: st.font, color: st.fill,
          angle: Math.round((Math.atan2(pending.m[1], pending.m[0]) * 180) / Math.PI), alpha: st.alpha,
        });
      }
      pending = undefined;
    };
    for (let i = 0; i < ops.fnArray.length; ++i) {
      const fn = ops.fnArray[i] as number;
      const args = ops.argsArray[i] as unknown[];
      if (fn === OPS['save']) stack.push({ ...st });
      else if (fn === OPS['restore']) st = stack.pop() ?? st;
      else if (fn === OPS['transform']) st.ctm = mul(matrixArg(args), st.ctm);
      else if (fn === OPS['setLineWidth']) st.lineWidth = args[0] as number;
      else if (fn === OPS['setFillRGBColor']) { st.fill = args[0] as string; fillIsPattern = false; }
      else if (fn === OPS['setStrokeRGBColor']) st.stroke = args[0] as string;
      else if (fn === OPS['setFillColorN']) fillIsPattern = true;
      else if (fn === OPS['setGState']) {
        for (const [key, value] of args[0] as [string, unknown][]) if (key === 'ca') st.alpha = value as number;
      } else if (fn === OPS['setFont']) {
        const font = page.commonObjs.get(args[0] as string) as { name?: string };
        st.font = baseFontName(font?.name ?? String(args[0]));
        st.size = args[1] as number;
      } else if (fn === OPS['beginText']) {
        tm = [1, 0, 0, 1, 0, 0];
        lm = tm;
      } else if (fn === OPS['moveText']) {
        lm = mul([1, 0, 0, 1, args[0] as number, args[1] as number], lm);
        tm = lm;
      } else if (fn === OPS['setTextMatrix']) {
        lm = matrixArg(args);
        tm = lm;
      } else if (fn === OPS['showText'] || fn === OPS['showSpacedText']) {
        const glyphs = args[0] as ({ unicode: string } | number | null)[];
        const text = glyphs.map((g) => (g !== null && typeof g === 'object' ? g.unicode : '')).join('');
        if (!pending) {
          const m = mul(tm, st.ctm);
          pending = { text: '', at: ap(m, 0, 0), m };
        }
        pending.text += text;
      } else if (fn === OPS['endText']) flushText();
      else if (fn === OPS['clip'] || fn === OPS['eoClip']) clipNext = true;
      else if (fn === OPS['constructPath']) {
        const op = args[0] as number;
        const data = (args[1] as ArrayLike<number>[])[0] ?? [];
        const points: [number, number][] = [];
        for (let j = 0; j < data.length;) {
          const code = data[j++]!;
          const n = code === 0 || code === 1 ? 2 : code === 2 ? 6 : code === 3 ? 4 : 0;
          for (let q = 0; q < n; q += 2) points.push(ap(st.ctm, data[j + q]!, data[j + q + 1]!));
          j += n;
        }
        if (points.length === 0) continue;
        const box = flipBox(boxOf(points));
        if (clipNext) {
          st.clip = box;
          clipNext = false;
        }
        const fills = [OPS['fill'], OPS['eoFill'], OPS['fillStroke'], OPS['eoFillStroke'], OPS['closeFillStroke'], OPS['closeEOFillStroke']].includes(op);
        const strokes = [OPS['stroke'], OPS['closeStroke'], OPS['fillStroke'], OPS['eoFillStroke'], OPS['closeFillStroke'], OPS['closeEOFillStroke']].includes(op);
        if (fills && fillIsPattern && !strokes) {
          events.push({ kind: 'gradient', box, alpha: st.alpha });
        } else if (fills || strokes) {
          events.push({
            kind: 'path', box, ...(fills ? { fill: st.fill } : {}),
            ...(strokes ? { stroke: st.stroke, lineWidth: st.lineWidth * scale(st.ctm) } : {}), alpha: st.alpha,
          });
        }
      } else if (fn === OPS['shadingFill']) {
        if (st.clip) events.push({ kind: 'gradient', box: st.clip, alpha: st.alpha });
      } else if (fn === OPS['paintImageXObject']) {
        const corners = [ap(st.ctm, 0, 0), ap(st.ctm, 1, 1)];
        events.push({ kind: 'image', box: flipBox(boxOf(corners)), pixels: [args[1] as number, args[2] as number], alpha: st.alpha });
      }
    }
    pages.push({ width, height, events });
  }
  return pages;
}

const close = (a: number, b: number, tolerance: number): boolean => Math.abs(a - b) <= tolerance;

/** Differences between two documents' events, described; empty when they match. */
export function compareEvents(expected: PageEvents[], actual: PageEvents[], tolerance = 0.02): string[] {
  const out: string[] = [];
  if (expected.length !== actual.length) out.push(`${expected.length} pages expected, ${actual.length} made`);
  for (let p = 0; p < Math.min(expected.length, actual.length); ++p) {
    const e = expected[p]!;
    const a = actual[p]!;
    if (!close(e.width, a.width, tolerance) || !close(e.height, a.height, tolerance)) {
      out.push(`page ${p + 1}: size ${e.width}x${e.height} expected, ${a.width}x${a.height} made`);
    }
    const n = Math.max(e.events.length, a.events.length);
    for (let i = 0; i < n; ++i) {
      const x = e.events[i];
      const y = a.events[i];
      if (!same(x, y, tolerance)) {
        out.push(`page ${p + 1} #${i}:\n  expected ${JSON.stringify(x)}\n  made     ${JSON.stringify(y)}`);
        if (out.length > 12) return out;
      }
    }
  }
  return out;
}

function same(x: DrawEvent | undefined, y: DrawEvent | undefined, tol: number): boolean {
  if (!x || !y || x.kind !== y.kind || !close(x.alpha, y.alpha, 0.002)) return false;
  const boxes = (b: Box, c: Box): boolean => b.every((v, i) => close(v, c[i]!, tol));
  switch (x.kind) {
    case 'text': {
      const t = y as typeof x;
      return x.text === t.text && x.font === t.font && x.color === t.color && x.angle === t.angle
        && close(x.x, t.x, tol) && close(x.y, t.y, tol) && close(x.size, t.size, 0.01);
    }
    case 'path': {
      const t = y as typeof x;
      return boxes(x.box, t.box) && x.fill === t.fill && x.stroke === t.stroke
        && (x.lineWidth === undefined || close(x.lineWidth, t.lineWidth ?? -1, 0.011));
    }
    case 'image': {
      const t = y as typeof x;
      return boxes(x.box, t.box) && x.pixels[0] === t.pixels[0] && x.pixels[1] === t.pixels[1];
    }
    case 'gradient':
      return boxes(x.box, (y as typeof x).box);
  }
}

async function load(path: string): Promise<PageEvents[]> {
  const bytes = readFileSync(path);
  return path.endsWith('.json') ? JSON.parse(bytes.toString()) as PageEvents[] : pdfEvents(new Uint8Array(bytes));
}

if (import.meta.main) {
  const [first, second] = process.argv.slice(2);
  if (!first) {
    console.error('usage: pdf-events.ts file.pdf [other.pdf|other.json]');
    process.exit(2);
  }
  const a = await load(first);
  if (!second) {
    console.log(JSON.stringify(a, null, 1));
  } else {
    const diffs = compareEvents(a, await load(second));
    console.log(diffs.length ? diffs.join('\n') : 'same');
    process.exitCode = diffs.length ? 1 : 0;
  }
}
