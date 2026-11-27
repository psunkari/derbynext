#!/usr/bin/env node
// Starts DerbyNext with the pretend FastTrack Q-series timer
// (timer/testing/fake-fasttrack-q.ts) as the timer on this computer, so you
// can race without a track:
//
//   npm run fake-timer -- [fake timer options]
//   npm run fake-timer -- --lanes 6 --dnf-rate 0.05
//
// Then switch on Settings → Track Timer on This Computer. The server runs the
// fake as the timer's "serial port" (DERBYNEXT_TIMER_COMMAND); the fake's own
// options are listed by `node timer/testing/fake-fasttrack-q.ts --help`, and
// --log defaults to fake-timer.log here. Everything else is as `npm start`
// (PORT, DERBYNEXT_DATA_DIR, ...). Stop with Ctrl-C.

import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (!args.includes('--log')) args.push('--log', resolve('fake-timer.log'));
const fake = join(root, 'timer/testing/fake-fasttrack-q.ts');
// The command is split at spaces, so paths with spaces won't do here
const command = [process.execPath, '--disable-warning=ExperimentalWarning', fake, ...args].join(' ');

const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'apps/server/src/main.ts')], {
  stdio: 'inherit',
  env: { ...process.env, DERBYNEXT_TIMER_COMMAND: command },
});
server.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => server.kill(sig));
console.log(`Fake FastTrack Q-series timer on this computer (log: ${args[args.indexOf('--log') + 1]}).`);
console.log('Switch on Settings → Track Timer on This Computer to use it.');
