// Strips EXIF, GPS, XMP, IPTC, and comment metadata segments from uploaded
// JPEG and PNG images without re-encoding pixel data, protecting household
// location coordinates and device identifiers in racer/car photos.

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICC_SIG = Buffer.from('ICC_PROFILE\0', 'ascii');
const PNG_DROP_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

function stripJpeg(buf: Buffer): Buffer {
  const parts: Buffer[] = [buf.subarray(0, 2)];
  let pos = 2;
  let stripped = false;

  while (pos < buf.length) {
    if (buf[pos] !== 0xff) return buf;
    let mPos = pos + 1;
    while (mPos < buf.length && buf[mPos] === 0xff) mPos++;
    if (mPos >= buf.length) return buf;
    const marker = buf[mPos]!;
    if (marker === 0x00) return buf;

    // EOI or SOS: copy remaining entropy-coded scan data through end of file
    if (marker === 0xd9 || marker === 0xda) {
      parts.push(buf.subarray(pos));
      return stripped ? Buffer.concat(parts) : buf;
    }
    // Standalone markers without a 2-byte length field (TEM, RST0..RST7, SOI)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      parts.push(buf.subarray(pos, mPos + 1));
      pos = mPos + 1;
      continue;
    }

    if (mPos + 3 > buf.length) return buf;
    const segLen = buf.readUInt16BE(mPos + 1);
    if (segLen < 2 || mPos + 1 + segLen > buf.length) return buf;
    const nextPos = mPos + 1 + segLen;

    // Strip COM (0xFE) and APP1..APP15 (0xE1..0xEF), keeping APP0 (JFIF, 0xE0),
    // APP2 ICC color profiles, and APP14 (Adobe color transform, 0xEE).
    const isIcc = marker === 0xe2
      && segLen >= 2 + ICC_SIG.length
      && buf.subarray(mPos + 3, mPos + 3 + ICC_SIG.length).equals(ICC_SIG);
    const drop = marker === 0xfe || (marker >= 0xe1 && marker <= 0xef && marker !== 0xee && !isIcc);
    if (drop) {
      stripped = true;
    } else {
      parts.push(buf.subarray(pos, nextPos));
    }
    pos = nextPos;
  }

  return stripped ? Buffer.concat(parts) : buf;
}

function stripPng(buf: Buffer): Buffer {
  const parts: Buffer[] = [buf.subarray(0, 8)];
  let pos = 8;
  let stripped = false;

  while (pos < buf.length) {
    if (pos + 12 > buf.length) return buf;
    const dataLen = buf.readUInt32BE(pos);
    const chunkEnd = pos + 12 + dataLen;
    if (dataLen > 0x7fffffff || chunkEnd > buf.length) return buf;
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    if (PNG_DROP_CHUNKS.has(type)) {
      stripped = true;
    } else {
      parts.push(buf.subarray(pos, chunkEnd));
    }
    pos = chunkEnd;
    if (type === 'IEND') {
      if (pos < buf.length) parts.push(buf.subarray(pos));
      break;
    }
  }

  return stripped ? Buffer.concat(parts) : buf;
}

/** Returns an image buffer with EXIF/GPS/XMP/IPTC/text metadata stripped; malformed or other formats pass through safely. */
export function stripImageMetadata(buf: Buffer): Buffer {
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    return stripJpeg(buf);
  }
  if (buf.length >= 20 && buf.subarray(0, 8).equals(PNG_SIG)) {
    return stripPng(buf);
  }
  return buf;
}
