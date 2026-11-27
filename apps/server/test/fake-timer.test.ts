// The pretend FastTrack Q-series timer (timer/testing/fake-fasttrack-q.ts)
// answers as the FastTrack profile (apps/server/src/timer/profiles.ts)
// expects: these patterns are the profile's own.

import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const FAKE = fileURLToPath(new URL('../../../timer/testing/fake-fasttrack-q.ts', import.meta.url));
// From the FastTrack-K profile
const PROBE = [/Micro Wizard|MICRO WIZARD/, /^K|Model: Q/];
const NO_LASER_RESET = /^[01][01]0[01] *[01][01][01]1$/;
const LANE_RESULT = / *([A-Z])=(\d+\.\d+)([^ ]?)/g;

class Fake {
  readonly proc: ChildProcessWithoutNullStreams;
  lines: string[] = [];
  #waiters: (() => void)[] = [];

  constructor(args: string[]) {
    this.proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', FAKE, ...args]);
    let buffer = '';
    this.proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      const parts = buffer.split('\r\n');
      buffer = parts.pop() ?? '';
      this.lines.push(...parts);
      for (const w of this.#waiters.splice(0)) w();
    });
  }

  send(cmd: string): void {
    this.proc.stdin.write(`${cmd}\r\n`);
  }

  /** The next line matching re (consuming lines before it), within ms. */
  async expect(re: RegExp, ms = 3000): Promise<string> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.lines.findIndex((l) => re.test(l));
      if (i >= 0) return this.lines.splice(0, i + 1)[i]!;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no line matching ${re}; got ${JSON.stringify(this.lines)}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.#waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  stop(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

function lanes(line: string): Map<string, { time: string; place: string }> {
  return new Map([...line.matchAll(LANE_RESULT)].map((m) => [m[1]!, { time: m[2]!, place: m[3] ?? '' }]));
}

test('fake Q-series timer: identifies itself, races a staged heat, and reports it as the driver reads it', async () => {
  const fake = new Fake(['--lanes', '4', '--start-delay', '0', '--reset-delay', '0', '--speed', '20', '--seed', '42']);
  try {
    fake.send('RV');
    await fake.expect(PROBE[0]!);
    assert.match(await fake.expect(PROBE[1]!), /Model: Q/);

    fake.send('RF');
    assert.doesNotMatch(await fake.expect(/^[01]{4} ?[01]{4}$/), NO_LASER_RESET, 'laser reset is supported');

    // Stage a heat with lane B empty, as the driver does: MG, then mask
    fake.send('MG');
    fake.send('MB');
    await fake.expect(/^\*$/);
    fake.send('RG');
    assert.equal(await fake.expect(/^RG[01]$/), 'RG1', 'the gate is closed for a staged heat');

    // Having seen the gate closed, the fake drops it and races
    const results = lanes(await fake.expect(/=\d+\.\d{3}/, 5000));
    assert.deepEqual([...results.keys()], ['A', 'B', 'C', 'D']);
    assert.equal(results.get('B')?.time, '0.000', 'masked lane');
    assert.equal(results.get('B')?.place, '');
    const places = ['A', 'C', 'D'].map((l) => results.get(l)!.place).sort();
    assert.deepEqual(places, ['!', '"', '#']);
    const byTime = ['A', 'C', 'D'].sort((a, b) => Number(results.get(a)!.time) - Number(results.get(b)!.time));
    assert.equal(results.get(byTime[0]!)!.place, '!', 'fastest is first');

    fake.send('RG');
    await fake.expect(/^RG[01]$/);
  } finally {
    fake.stop();
  }
});

test('fake Q-series timer: control port sets the next results, including ties and cars that do not finish', async () => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const fake = new Fake(['--lanes', '3', '--start', 'manual', '--race-timeout', '4', '--speed', '20',
    '--control-port', String(port)]);
  try {
    fake.send('RV');
    await fake.expect(/Model: Q/);
    const post = async (path: string) => {
      for (let i = 0; ; ++i) {
        try {
          return await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST' });
        } catch (err) {
          if (i > 20) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    };
    assert.equal((await post('/next?A=3.2&B=3.2&C=dnf')).status, 200);
    fake.send('MG');
    assert.equal((await post('/start')).status, 200);
    const results = lanes(await fake.expect(/=\d+\.\d{3}/, 5000));
    assert.deepEqual(results.get('A'), { time: '3.200', place: '!' });
    assert.deepEqual(results.get('B'), { time: '3.200', place: '!' }, 'a tie shares the place');
    assert.equal(results.get('C')?.time, '0.000', 'did not finish (the driver reads 9.999)');

    // Unplugged: no answers at all
    await post('/unplug');
    fake.send('RG');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fake.lines.filter((l) => l.startsWith('RG')).length, 0);
  } finally {
    fake.stop();
  }
});
