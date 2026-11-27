// Reads what printables need from a TrueType font file: which characters it
// has, and how wide each is. (PDFKit embeds the font itself; this lets the
// layout measure text without PDFKit, so tests and the RecordingSurface agree
// with the printed page.)

export class TrueTypeMetrics {
  /** Font units per em: widths are divided by this. */
  readonly unitsPerEm: number;
  /** The font's PostScript name (name table, id 6). */
  readonly postscriptName: string;
  readonly #glyphs = new Map<number, number>();
  readonly #advances: number[] = [];

  constructor(file: Buffer) {
    const tables = new Map<string, number>();
    const numTables = file.readUInt16BE(4);
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + 16 * i;
      tables.set(file.toString('latin1', rec, rec + 4), file.readUInt32BE(rec + 8));
    }
    const at = (tag: string): number => {
      const offset = tables.get(tag);
      if (offset === undefined) throw new Error(`Font has no ${tag} table`);
      return offset;
    };
    this.unitsPerEm = file.readUInt16BE(at('head') + 18);
    const numberOfHMetrics = file.readUInt16BE(at('hhea') + 34);
    const hmtx = at('hmtx');
    for (let i = 0; i < numberOfHMetrics; i++) this.#advances.push(file.readUInt16BE(hmtx + 4 * i));
    this.#readCmap(file, at('cmap'));
    this.postscriptName = readPostscriptName(file, tables.get('name'));
  }

  #readCmap(file: Buffer, cmap: number): void {
    // Prefer a full Unicode table (format 12), else the BMP one (format 4)
    const n = file.readUInt16BE(cmap + 2);
    let best: { offset: number; format: number } | undefined;
    for (let i = 0; i < n; i++) {
      const rec = cmap + 4 + 8 * i;
      const platform = file.readUInt16BE(rec);
      const encoding = file.readUInt16BE(rec + 2);
      const offset = cmap + file.readUInt32BE(rec + 4);
      const format = file.readUInt16BE(offset);
      const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
      if (!unicode || (format !== 4 && format !== 12)) continue;
      if (!best || format > best.format) best = { offset, format };
    }
    if (!best) {
      // A symbol font (platform 3, encoding 0): its characters sit at 0xF000 + byte
      for (let i = 0; i < n; i++) {
        const rec = cmap + 4 + 8 * i;
        const offset = cmap + file.readUInt32BE(rec + 4);
        if (file.readUInt16BE(rec) === 3 && file.readUInt16BE(offset) === 4) best = { offset, format: 4 };
      }
    }
    if (!best) throw new Error('Font has no Unicode character map');
    if (best.format === 12) {
      const groups = file.readUInt32BE(best.offset + 12);
      for (let g = 0; g < groups; g++) {
        const rec = best.offset + 16 + 12 * g;
        const start = file.readUInt32BE(rec);
        const end = file.readUInt32BE(rec + 4);
        const glyph = file.readUInt32BE(rec + 8);
        for (let c = start; c <= end; c++) this.#glyphs.set(c, glyph + (c - start));
      }
      return;
    }
    const o = best.offset;
    const segCount = file.readUInt16BE(o + 6) / 2;
    const ends = o + 14;
    const starts = ends + 2 * segCount + 2;
    const deltas = starts + 2 * segCount;
    const rangeOffsets = deltas + 2 * segCount;
    for (let s = 0; s < segCount; s++) {
      const end = file.readUInt16BE(ends + 2 * s);
      const start = file.readUInt16BE(starts + 2 * s);
      const delta = file.readInt16BE(deltas + 2 * s);
      const rangeOffset = file.readUInt16BE(rangeOffsets + 2 * s);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let glyph: number;
        if (rangeOffset === 0) {
          glyph = (c + delta) & 0xffff;
        } else {
          const at = rangeOffsets + 2 * s + rangeOffset + 2 * (c - start);
          glyph = file.readUInt16BE(at);
          if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
        }
        if (glyph !== 0) this.#glyphs.set(c >= 0xf000 && c <= 0xf0ff ? c - 0xf000 : c, glyph);
      }
    }
  }

  /** Whether the font has a picture for this character. */
  has(codePoint: number): boolean {
    return this.#glyphs.has(codePoint);
  }

  /** The character's advance width in thousandths of the font size (0 when the font lacks it). */
  width(codePoint: number): number {
    const glyph = this.#glyphs.get(codePoint);
    if (glyph === undefined) return 0;
    const advance = this.#advances[Math.min(glyph, this.#advances.length - 1)] ?? 0;
    return (advance * 1000) / this.unitsPerEm;
  }
}

/** Name id 6 from the name table: UTF-16 for Windows/Unicode records, else one byte per letter. */
function readPostscriptName(file: Buffer, name: number | undefined): string {
  if (name === undefined) return '';
  const count = file.readUInt16BE(name + 2);
  const strings = name + file.readUInt16BE(name + 4);
  let fallback = '';
  for (let i = 0; i < count; i++) {
    const rec = name + 6 + 12 * i;
    if (file.readUInt16BE(rec + 6) !== 6) continue;
    const platform = file.readUInt16BE(rec);
    const length = file.readUInt16BE(rec + 8);
    const start = strings + file.readUInt16BE(rec + 10);
    const bytes = file.subarray(start, start + length);
    if (platform === 3 || platform === 0) {
      let out = '';
      for (let j = 0; j + 1 < bytes.length; j += 2) out += String.fromCharCode(bytes.readUInt16BE(j));
      return out;
    }
    fallback = bytes.toString('latin1');
  }
  return fallback;
}
