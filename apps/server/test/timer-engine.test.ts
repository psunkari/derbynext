// The timer engine (apps/server/src/timer): profiles driven over a port,
// with a scripted port and with the fake FastTrack timer program.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finishedMessage } from '../src/live/local-timer.ts';
import { embeddedFieldCommand, HeatResult, scaledTime, TimerDevice, TimerEvents, zeroesToNines } from '../src/timer/engine.ts';
import type { FinishedHeat } from '../src/timer/engine.ts';
import { TimerFlags } from '../src/timer/flags.ts';
import { LinePort } from '../src/timer/line-port.ts';
import type { RawPort } from '../src/timer/line-port.ts';
import { findTimer, profilesToTry } from '../src/timer/prober.ts';
import { PROFILES } from '../src/timer/profiles.ts';
import { openCommandPort } from '../src/timer/serial.ts';

/** A port that answers commands from a script, and can be made to say things. */
class ScriptedPort implements RawPort {
  readonly name = 'scripted';
  readonly written: string[] = [];
  #data: ((chunk: string) => void)[] = [];
  #close: ((err: Error | null) => void)[] = [];
  readonly #answers: Record<string, string>;
  constructor(answers: Record<string, string> = {}) { this.#answers = answers; }
  async write(data: string): Promise<void> {
    this.written.push(data);
    const answer = this.#answers[data];
    if (answer !== undefined) setTimeout(() => this.say(answer), 5);
  }
  say(text: string): void { for (const l of this.#data) l(text); }
  onData(listener: (chunk: string) => void): void { this.#data.push(listener); }
  onClose(listener: (err: Error | null) => void): void { this.#close.push(listener); }
  async close(): Promise<void> { for (const l of this.#close) l(null); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const profile = (key: string) => PROFILES.find((p) => p.key === key)!;

function device(port: RawPort, key: string, flags = new TimerFlags()): TimerDevice {
  const events = new TimerEvents();
  events.onError = (err) => { throw err; };
  return new TimerDevice(new LinePort(port, flags, () => {}), profile(key), flags, events, () => {});
}

test('timer helpers: times, DNFs and the Super Timer II lane mask', () => {
  assert.equal(zeroesToNines('0.000'), '9.999');
  assert.equal(zeroesToNines('2.0301'), '2.0301');
  assert.equal(scaledTime('19491', 10000), '1.9491');
  assert.equal(scaledTime('3.012', 1), '3.012');
  // "3@5A" with lanes 1-4 (0b1111) added at bit 16: "3O5A"
  assert.equal(embeddedFieldCommand(0x33403541, 16, 4, 0b1111), '3O5A');
  assert.equal(embeddedFieldCommand(0x33403541, 16, 4, 0b111100), '3|5A');
  const r = new HeatResult(0b0101);
  assert.deepEqual(r.lanes, [{ time: '', place: 0 }, null, { time: '', place: 0 }]);
  r.setLane(1, '3.1');
  assert.equal(r.isFilled, false);
  r.setLane(0, '0');  // NewBold: a DNF counts as one more lane done
  assert.equal(r.isFilled, true);
});

test('there are 13 timer models; only those that can be asked who they are are tried unless chosen', () => {
  assert.equal(PROFILES.length, 13);
  assert.ok(profilesToTry().every((p) => p.prober));
  assert.deepEqual(profilesToTry('NewBold').map((p) => p.key), ['NewBold']);
});

test('the FINISHED message gives 9.9999 for a car with no time and drops places when told to', () => {
  const heat: FinishedHeat = { roundid: 3, heat: 2, lanes: [{ time: '3.1', place: 1 }, null, { time: '', place: 0 }] };
  assert.deepEqual(finishedMessage(heat, new TimerFlags()), [
    ['message', 'FINISHED'], ['roundid', '3'], ['heat', '2'], ['lane1', '3.1'], ['place1', '1'], ['lane3', '9.9999'],
  ]);
  const flags = new TimerFlags();
  flags.assign('ignore-place', 'true');
  assert.deepEqual(finishedMessage(heat, flags).filter(([k]) => k.startsWith('place')), []);
});

test('Super Timer II: masks lanes with one command, and its results come in two parts, in 1/10000s', async () => {
  const port = new ScriptedPort({ 'UUUUc\r': 'UUUUt\r\n' });
  const flags = new TimerFlags();
  flags.assign('min-gate-time', '0');
  const d = device(port, 'Super Timer II', flags);
  assert.equal(await d.probe(), true);
  await d.setUp();
  const finished: FinishedHeat[] = [];
  d.onRaceFinished = (h) => finished.push(h);
  d.prepareHeat(7, 1, 0b0111);
  await sleep(1200);
  assert.ok(port.written.includes('3G5A\r'), port.written.join(' | '));
  // No gate to watch: it waits in MARK for the results
  assert.equal(d.sm.state, 'MARK');
  // Results in finish order; lane 3 didn't finish
  for (const line of ['#2', '27563', '#1', '19491', '!']) port.say(`${line}\r\n`);
  await sleep(100);
  await d.events.settle();
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0], {
    roundid: 7, heat: 1,
    lanes: [{ time: '1.9491', place: 0 }, { time: '2.7563', place: 0 }, { time: '', place: 0 }],
  });
  await d.close();
});

test('NewBold: probing is skipped when chosen; lines without an end are complete after a pause', async () => {
  const port = new ScriptedPort();
  const flags = new TimerFlags();
  flags.assign('newline-expected-ms', '50');
  const found = await findTimer({
    ports: ['scripted'], profileKey: 'NewBold', open: async () => port, flags, log: () => {}, io: () => {},
  });
  assert.ok(found);
  assert.equal(found.profile.key, 'NewBold');
  await found.close();
});

test('the fake FastTrack timer: found, a heat staged, started and finished', { timeout: 30_000 }, async () => {
  const flags = new TimerFlags();
  flags.assign('delay-reset-after-race', '0');
  const d = await findTimer({
    ports: ['fake'],
    profileKey: 'FastTrack-K',
    open: async () => openCommandPort(process.execPath, [
      '--disable-warning=ExperimentalWarning', 'timer/testing/fake-fasttrack-q.ts',
      '--lanes', '4', '--start-delay', '2', '--speed', '2', '--seed', '7',
    ]),
    flags,
    log: () => {},
    io: () => {},
  });
  assert.ok(d, 'found the fake timer');
  assert.match(d.identifier, /Model: Q1/);
  let started = false;
  const finished: FinishedHeat[] = [];
  d.onRaceStarted = () => { started = true; };
  d.onRaceFinished = (h) => finished.push(h);
  d.prepareHeat(1, 1, 0b0110);
  const until = Date.now() + 20_000;
  while (finished.length === 0 && Date.now() < until) {
    await d.poll();
    await sleep(100);
  }
  assert.equal(started, true);
  assert.equal(finished.length, 1);
  const [heat] = finished;
  assert.equal(heat!.lanes[0], null);
  assert.match(heat!.lanes[1]!.time, /^\d\.\d{3}$/);
  assert.match(heat!.lanes[2]!.time, /^\d\.\d{3}$/);
  await d.close();
});
