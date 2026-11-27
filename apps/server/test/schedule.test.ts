// The scheduler must produce exactly DerbyNet's schedules. Compare against the
// frozen DerbyNet fixture across lane counts, roster sizes, and runs
// per lane.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeOrderedScheduleForTest, makeRotationScheduleForTest } from '../src/domain/schedule.ts';

const expected = JSON.parse(
  readFileSync(new URL('./fixtures/schedule-derbynet.json', import.meta.url), 'utf8'),
) as unknown[];

test("schedules match DerbyNet's", () => {
  const cases: [string, number, number, number, number][] = [];
  for (const lanes of [2, 3, 4, 5, 6, 8]) {
    for (let cars = lanes; cars <= 40; cars++) {
      for (const times of [1, 2, 3]) {
        cases.push(['ordered', lanes, cars, times, 0]);
        if (cars % 5 === 0) cases.push(['ordered', lanes, cars, times, 1]);
        if (cars % 7 === 0) cases.push(['rotation', lanes, cars, times, 0]);
      }
    }
  }
  assert.equal(expected.length, cases.length);
  cases.forEach(([kind, lanes, cars, times, max], i) => {
    const o: Record<string, unknown> = {};
    const sink = { set: (k: string, v: unknown) => { o[k] = v; }, failure: (c: string) => { o.outcome = c; } };
    const s = kind === 'ordered'
      ? makeOrderedScheduleForTest(lanes, cars, times, max, sink)
      : makeRotationScheduleForTest(lanes, cars, times, sink);
    assert.deepEqual([s, Object.keys(o).length ? o : []], expected[i], `${kind} ${lanes} lanes, ${cars} cars, ${times}x, max ${max}`);
  });
});
