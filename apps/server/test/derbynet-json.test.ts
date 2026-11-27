// JSON text as DerbyNet wrote it to the database (against PHP 8.3's
// outputs), reply values, and form bodies.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EmptyObject,
  JsonFloat,
  jsonCompact,
  jsonEncode,
  jsonEncodeUnescaped,
  jsonPretty,
} from '../src/http/derbynet-json.ts';
import { parseForm, replyJson } from '../src/http/wire.ts';
import { isAllZeroes, parseHeatResults } from '../src/domain/heat-results.ts';

test('json_encode flavors', () => {
  assert.equal(jsonEncode({ url: 'ws://x/y', cmd: 'é' }), '{"url":"ws:\\/\\/x\\/y","cmd":"\\u00e9"}');
  assert.equal(jsonEncodeUnescaped({ a: 'x/y', b: 'é' }), '{"a":"x/y","b":"é"}');
});

test('form bodies: fields as sent, the last of a repeated name winning', () => {
  const p = parseForm('action=timer-message&message=FINISHED&lane1=2.581&place.1=2&a+b=c%20d&lane1=9&x[a]=1');
  assert.equal(p.get('lane1'), '9');
  assert.equal(p.get('place.1'), '2');
  assert.equal(p.get('a b'), 'c d');
  assert.equal(p.get('x[a]'), '1');
});

test('reply values: numbers stay numbers and text stays text', () => {
  assert.deepEqual(replyJson({ carnumber: 101, lastname: '123', password: '0123', time: '3.000', t: new JsonFloat(2.5),
    m: new Map([['a', 1]]), none: {}, empty: new EmptyObject(), list: [] }),
  { carnumber: 101, lastname: '123', password: '0123', time: '3.000', t: 2.5, m: { a: 1 }, none: {}, empty: {}, list: [] });
});

test('heat result parsing', () => {
  const post = parseForm('action=timer-message&message=FINISHED&lane1=2.581&lane3=1.692&lane9=1&lane_count=4&place2=1');
  assert.deepEqual(parseHeatResults(post, 4), [{ time: '2.581' }, { place: '1' }, { time: '1.692' }, {}]);
  assert.equal(isAllZeroes([{ time: '0.000' }, { time: '0' }]), true);
  assert.equal(isAllZeroes([{ time: '0.000' }, {}]), false);
  assert.equal(isAllZeroes([{ time: '0.001' }]), false);
});

test('json_encode pretty + numeric check, as DerbyNet printed it', () => {
  assert.equal(jsonPretty({ a: '1', b: '2.50', c: 'x/y', d: [], e: {}, f: new JsonFloat(2), g: true, h: null }),
    '{\n    "a": 1,\n    "b": 2.5,\n    "c": "x\\/y",\n    "d": [],\n    "e": [],\n    "f": 2,\n    "g": true,\n    "h": null\n}');
  assert.equal(jsonPretty(new EmptyObject()), '{}');
  assert.equal(jsonPretty([1, ['a']]), '[\n    1,\n    [\n        "a"\n    ]\n]');
  assert.equal(jsonPretty('1e3'), '1000');
  // Checked against PHP 8.3: json_encode([...], JSON_NUMERIC_CHECK)
  assert.equal(jsonPretty([2, 231.0, 2.5, '231.0', 1e25, 0.1 + 0.2, -0, 1e15, 1e-5, 1.5e-7]).replace(/\s/g, ''),
    '[2,231,2.5,231,1.0e+25,0.30000000000000004,-0,1000000000000000,1.0e-5,1.5e-7]');
  assert.equal(jsonPretty('007'), '7');
});
