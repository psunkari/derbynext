// Kiosk nicknames (a CRC of the kiosk address) and message decoding, against
// frozen DerbyNet outputs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { madlibString } from '../src/domain/kiosks.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/kiosks-derbynet.json', import.meta.url), 'utf8'),
) as { madlib: string[]; json: string[] };

test("screen names match DerbyNet's", () => {
  const addrs = ['kiosk1-abcDEF', '127.0.0.1+54321', 'héllo', 'x', '', '::1+60000'];
  for (let i = 0; i < 200; i++) addrs.push(`kiosk${i}-${(i * 2654435761 >>> 0).toString(36)}`);
  assert.equal(fixture.madlib.length, addrs.length);
  addrs.forEach((a, i) => { assert.equal(madlibString(a), fixture.madlib[i], a); });
});

test("DerbyNet's stored JSON reads and writes back the same", async () => {
  const { jsonDecode, jsonPretty } = await import('../src/http/derbynet-json.ts');
  const inputs = ['{"b":1,"2":[1.0,2,{}],"a":"x\\/y"}', 'bad', '[]', '{}', '1e3', '"\\u00e9"', '{"type":"offer","sdp":"v=0\\r\\no=- 1"}',
    '[0.1,-2.5e-7,12345678901234567890,"12","1.50"]', '{"k":{"9":1,"1":2}}', '  [true, false, null]  ', '[1,]'];
  assert.equal(fixture.json.length, inputs.length);
  inputs.forEach((s, i) => { assert.equal(jsonPretty(jsonDecode(s)), fixture.json[i], s); });
});
