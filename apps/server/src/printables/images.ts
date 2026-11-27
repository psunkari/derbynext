// Reads pictures for printables: their type and pixel size, from the file's
// own header, as FPDF needs to size them.

import { readFileSync } from 'node:fs';
import type { ImageSource } from './surface.ts';

/** Type and size of a JPEG or PNG, or undefined for anything else. */
export function imageInfo(data: Buffer): { type: 'jpeg' | 'png'; width: number; height: number } | undefined {
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString('latin1', 12, 16) === 'IHDR') {
    return { type: 'png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) { ++i; continue; }
      const marker = data[i + 1]!;
      if (marker === 0xff) { ++i; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const length = data.readUInt16BE(i + 2);
      // Start-of-frame markers, but not DHT (c4), JPG (c8) or DAC (cc)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { type: 'jpeg', height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
      }
      i += 2 + length;
    }
  }
  return undefined;
}

/** Loads a picture file, failing the way FPDF did for ones it can't use. */
export function loadImage(path: string): ImageSource {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    throw new Error(`Can't open image file: ${path}`);
  }
  const info = imageInfo(data);
  if (!info) throw new Error(`Unsupported image type: ${path}`);
  return { key: path, data, ...info };
}
