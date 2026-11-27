// The printables' QR encoder (printables/qr.ts). Scanning is checked by
// hand with a decoder; here, the structure a scanner relies on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qrCode } from '../src/printables/qr.ts';

/** The format bits around the top-left finder, unmasked: [level bits, mask]. */
function format(modules: boolean[][]): [number, number] {
  let bits = 0;
  const read = (x: number, y: number, i: number) => { if (modules[y]![x]) bits |= 1 << i; };
  for (let i = 0; i <= 5; i++) read(8, i, i);
  read(8, 7, 6);
  read(8, 8, 7);
  read(7, 8, 8);
  for (let i = 9; i < 15; i++) read(14 - i, 8, i);
  const data = (bits ^ 0x5412) >>> 10;
  return [data >>> 3, data & 7];
}

test('a QR code has finders, timing, and level M format information', () => {
  for (const text of ['hi', 'https://derby.pack153.org/signup?code=K7Q4PX', 'Zoë Brontë', 'x'.repeat(150)]) {
    const q = qrCode(text);
    const n = q.modules.length;
    assert.equal(n, q.version * 4 + 17);
    // Each finder: a dark ring, a light ring, a dark 3×3 centre
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]] as const) {
      assert.ok(q.modules[cy]![cx] && q.modules[cy - 3]![cx] && !q.modules[cy - 2]![cx], `${text}: finder at ${cx},${cy}`);
    }
    for (let i = 8; i < n - 8; i++) assert.equal(q.modules[6]![i], i % 2 === 0, `${text}: timing`);
    assert.deepEqual(format(q.modules), [0b00, q.mask], `${text}: format`);
    assert.ok(q.modules[n - 8]![8], 'the dark module');
  }
});

test('versions grow with the text, up to version 10', () => {
  assert.equal(qrCode('hi').version, 1);
  assert.equal(qrCode('https://derby.pack153.org/signup?code=K7Q4PX').version, 4);
  assert.equal(qrCode('w'.repeat(213)).version, 10);
  assert.throws(() => qrCode('w'.repeat(214)), /too long/);
});
