// Serial ports without native code: the port's device file, set to the
// timer's speed with stty (on the same open file, so the settings hold), read
// and written as a stream. Works on Linux (a Raspberry Pi included) and macOS.
// Windows is experimental: `mode` sets the port up, then \\.\COMn is opened.
//
// For testing, a "command" port runs a program that speaks the timer's
// protocol on its standard input and output (like the fake FastTrack timer).

import { execFile, spawn } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { platform } from 'node:os';
import { join } from 'node:path';
import { ReadStream } from 'node:tty';
import { promisify } from 'node:util';
import type { RawPort } from './line-port.ts';
import type { Profile } from './profiles.ts';

const run = promisify(execFile);

export interface SerialPortInfo {
  /** The path to open: /dev/serial/by-id/usb-FTDI_... (stable across reboots) or /dev/ttyUSB0 */
  path: string;
  /** What it is, when known (e.g. "FTDI FT232R USB UART") */
  label: string;
}

/** The serial ports on this computer that a timer might be on. */
export function listSerialPorts(): SerialPortInfo[] {
  const os = platform();
  if (os === 'win32') return [];
  const ports: SerialPortInfo[] = [];
  const seen = new Set<string>();
  // Linux: stable names, with the adapter's maker and model
  const byId = '/dev/serial/by-id';
  if (existsSync(byId)) {
    for (const name of readdirSync(byId).sort()) {
      const path = join(byId, name);
      try {
        seen.add(realpathSync(path));
      } catch {
        continue;
      }
      ports.push({ path, label: name.replace(/^usb-/, '').replace(/-if\d+.*$/, '').replace(/_/g, ' ') });
    }
  }
  const patterns = os === 'darwin'
    ? [/^cu\.(usbserial|usbmodem|SLAB|wchusbserial|PL2303).*/]
    : [/^ttyUSB\d+$/, /^ttyACM\d+$/, /^ttyAMA\d+$/, /^ttyS0$/];
  try {
    for (const name of readdirSync('/dev').sort()) {
      if (!patterns.some((p) => p.test(name))) continue;
      const path = `/dev/${name}`;
      if (seen.has(path)) continue;
      ports.push({ path, label: name });
    }
  } catch {
    // no /dev
  }
  return ports;
}

/** The serial ports on Windows (asks PowerShell; empty if it can't). */
export async function listWindowsPorts(): Promise<SerialPortInfo[]> {
  try {
    const { stdout } = await run('powershell', ['-NoProfile', '-Command', '[System.IO.Ports.SerialPort]::GetPortNames()']);
    return stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((p) => ({ path: p, label: p }));
  } catch {
    return [];
  }
}

function sttyArgs(params: Profile['params']): string[] {
  const parity = params.parity === 1 ? ['parenb', 'parodd'] : params.parity === 2 ? ['parenb', '-parodd'] : ['-parenb'];
  return [
    String(params.baud), `cs${params.data || 8}`, params.stop === 2 ? 'cstopb' : '-cstopb', ...parity,
    'raw', '-echo', '-echoe', '-echok', '-echoctl', '-echoke', 'clocal', 'cread', '-crtscts', '-ixon', '-ixoff',
    'min', '1', 'time', '0',
  ];
}

class StreamPort implements RawPort {
  readonly name: string;
  readonly #write: (data: string) => Promise<void>;
  readonly #close: () => Promise<void>;
  readonly #dataListeners: ((chunk: string) => void)[] = [];
  readonly #closeListeners: ((err: Error | null) => void)[] = [];
  #closed = false;
  #closePromise: Promise<void> | null = null;

  constructor(name: string, write: (data: string) => Promise<void>, close: () => Promise<void>) {
    this.name = name;
    this.#write = write;
    this.#close = close;
  }

  data(chunk: string): void { for (const l of this.#dataListeners) l(chunk); }
  ended(err: Error | null): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const l of this.#closeListeners) l(err);
  }

  write(data: string): Promise<void> { return this.#write(data); }
  onData(listener: (chunk: string) => void): void { this.#dataListeners.push(listener); }
  onClose(listener: (err: Error | null) => void): void { this.#closeListeners.push(listener); }
  async close(): Promise<void> {
    this.ended(null);
    await (this.#closePromise ??= this.#close());
  }
}

/** Opens a serial port at the profile's speed, bits and parity. */
export async function openSerialPort(path: string, params: Profile['params']): Promise<RawPort> {
  if (platform() === 'win32') return openWindowsPort(path, params);
  // O_NONBLOCK so opening doesn't wait for a modem; the tty streams cope
  const fd = openSync(path, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
  const stat = fstatSync(fd);
  try {
    // stty on our own open file: macOS drops the settings when the last open file closes
    await new Promise<void>((resolve, reject) => {
      const stty = spawn('stty', sttyArgs(params), { stdio: [fd, 'ignore', 'pipe'] });
      let err = '';
      stty.stderr?.on('data', (d: Buffer) => { err += d.toString(); });
      stty.on('error', reject);
      stty.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`stty: ${err.trim() || `exit ${code}`}`)));
    });
  } catch (err) {
    try { closeSync(fd); } catch { /* already closed */ }
    throw err;
  }
  let stream: ReadStream;
  try {
    stream = new ReadStream(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* already closed */ }
    throw err;
  }
  stream.setEncoding('latin1');
  const port = new StreamPort(path, (data) => new Promise((resolve, reject) => {
    stream.write(Buffer.from(data, 'latin1'), (err) => err ? reject(err) : resolve());
  }), async () => {
    await new Promise<void>((resolve) => {
      if (stream.closed) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 200);
      timer.unref();
      stream.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      stream.destroy();
    });
    // macOS libuv uv_tty_init can leave the original fd open after stream destruction
    try {
      const cur = fstatSync(fd);
      if (cur.dev === stat.dev && cur.ino === stat.ino && cur.rdev === stat.rdev) closeSync(fd);
    } catch {
      // already closed
    }
  });
  stream.on('data', (chunk: string) => port.data(chunk));
  stream.on('error', (err) => port.ended(err));
  stream.on('close', () => port.ended(null));
  return port;
}

async function openWindowsPort(path: string, params: Profile['params']): Promise<RawPort> {
  const parity = params.parity === 1 ? 'o' : params.parity === 2 ? 'e' : 'n';
  await run('mode', [path, `BAUD=${params.baud}`, `PARITY=${parity}`, `DATA=${params.data || 8}`, `STOP=${params.stop || 1}`,
    'to=off', 'xon=off', 'dtr=on', 'rts=on']);
  const handle = await open(`\\\\.\\${path}`, 'r+');
  const port = new StreamPort(path, async (data) => { await handle.write(Buffer.from(data, 'latin1')); }, async () => {
    await handle.close();
  });
  const input = handle.createReadStream({ encoding: 'latin1', autoClose: false });
  input.on('data', (chunk) => port.data(String(chunk)));
  input.on('error', (err) => port.ended(err));
  input.on('end', () => port.ended(null));
  return port;
}

/**
 * Runs a program that speaks the timer's protocol on stdin/stdout (for
 * testing). Each write gets a CR LF, as DerbyNet's subprocess port did, so a
 * program can read its input a line at a time.
 */
export function openCommandPort(command: string, args: string[] = []): RawPort {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdout.setEncoding('latin1');
  const port = new StreamPort('test-command', (data) => new Promise((resolve, reject) => {
    child.stdin.write(Buffer.from(`${data}\r\n`, 'latin1'), (err) => err ? reject(err) : resolve());
  }), async () => {
    child.stdin.end();
    child.kill();
  });
  child.stdout.on('data', (chunk: string) => port.data(chunk));
  child.on('error', (err) => port.ended(err));
  child.on('exit', () => port.ended(null));
  child.stdin.on('error', (err) => port.ended(err));
  return port;
}
