// The browser's serial ports (Web Serial: Chrome and Edge on a computer) as
// the timer engine's RawPort, and a clock run by a Web Worker, so the engine
// keeps its pace when the timer page's tab is in the background.

import type { Clock } from '../../server/src/timer/clock.ts';
import type { RawPort } from '../../server/src/timer/line-port.ts';
import type { Profile } from '../../server/src/timer/profiles.ts';

/* The parts of Web Serial used here (TypeScript's DOM types don't have it yet). */
export interface SerialPortInfo { usbVendorId?: number; usbProductId?: number }
export interface SerialPortLike {
  getInfo(): SerialPortInfo;
  open(options: { baudRate: number; dataBits?: number; stopBits?: number; parity?: 'none' | 'even' | 'odd'; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  setSignals?(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
}
export interface SerialLike extends EventTarget {
  getPorts(): Promise<SerialPortLike[]>;
  requestPort(options?: { filters?: SerialPortInfo[] }): Promise<SerialPortLike>;
}

export function webSerial(): SerialLike | null {
  return 'serial' in navigator ? (navigator as unknown as { serial: SerialLike }).serial : null;
}

const hex = (n: number) => n.toString(16).padStart(4, '0');

/** A name for each port: "USB 0403:6001" (the vendor and product), "#2" for a second one alike. */
export function namePorts(ports: SerialPortLike[]): Map<string, SerialPortLike> {
  const named = new Map<string, SerialPortLike>();
  for (const port of ports) {
    const info = port.getInfo();
    const base = info.usbVendorId !== undefined ? `USB ${hex(info.usbVendorId)}:${hex(info.usbProductId ?? 0)}` : 'Serial port';
    let name = base;
    for (let n = 2; named.has(name); ++n) name = `${base} #${n}`;
    named.set(name, port);
  }
  return named;
}

/** Opens a port at the profile's speed, bits and parity. */
export async function openWebSerialPort(name: string, port: SerialPortLike, params: Profile['params']): Promise<RawPort> {
  if (port.readable || port.writable) await port.close().catch(() => {});
  await port.open({
    baudRate: params.baud,
    dataBits: params.data || 8,
    stopBits: params.stop === 2 ? 2 : 1,
    parity: params.parity === 1 ? 'odd' : params.parity === 2 ? 'even' : 'none',
  });
  // Match POSIX open() DTR/RTS assertion for RS-232 adapters and powered timers
  await port.setSignals?.({ dataTerminalReady: true, requestToSend: true }).catch(() => {});
  return new WebSerialPort(name, port);
}

class WebSerialPort implements RawPort {
  readonly name: string;
  readonly #port: SerialPortLike;
  readonly #dataListeners: ((chunk: string) => void)[] = [];
  readonly #closeListeners: ((err: Error | null) => void)[] = [];
  #reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  #writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  #reading: Promise<void>;
  #closing = false;
  #closed = false;

  constructor(name: string, port: SerialPortLike) {
    this.name = name;
    this.#port = port;
    this.#reading = this.#read();
  }

  async #read(): Promise<void> {
    let failure: Error | null = null;
    // A garbled byte (parity, framing) ends one stream and the port offers
    // another; unplugging leaves none
    while (!this.#closing && this.#port.readable) {
      const reader = this.#port.readable.getReader();
      this.#reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          failure = null;
          // The timers speak plain bytes: one character each
          let chunk = '';
          for (const b of value) chunk += String.fromCharCode(b);
          for (const l of this.#dataListeners) l(chunk);
        }
      } catch (err) {
        failure = err as Error;
      } finally {
        reader.releaseLock();
        this.#reader = null;
      }
    }
    if (this.#closing) failure = null;
    else failure ??= new Error('The timer was unplugged.');
    this.#finish(failure);
  }

  #finish(err: Error | null): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const l of this.#closeListeners) l(err);
  }

  async write(data: string): Promise<void> {
    const writable = this.#port.writable;
    if (!writable) throw new Error('The port is closed.');
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; ++i) bytes[i] = data.charCodeAt(i) & 0xff;
    const writer = writable.getWriter();
    this.#writer = writer;
    try {
      await writer.write(bytes);
    } finally {
      if (this.#writer === writer) this.#writer = null;
      writer.releaseLock();
    }
  }

  onData(listener: (chunk: string) => void): void { this.#dataListeners.push(listener); }
  onClose(listener: (err: Error | null) => void): void { this.#closeListeners.push(listener); }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    await this.#reader?.cancel().catch(() => {});
    await this.#writer?.abort().catch(() => {});
    this.#writer = null;
    await this.#reading;
    await this.#port.close().catch(() => {});
    this.#finish(null);
  }
}

/** Timeouts kept by a Web Worker: browsers don't slow a worker down when its page's tab is hidden. */
export function workerClock(): Clock | null {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined') return null;
  const source = `const t = new Map();
onmessage = (e) => {
  const [id, ms] = e.data;
  if (ms === null) { clearTimeout(t.get(id)); t.delete(id); return; }
  t.set(id, setTimeout(() => { t.delete(id); postMessage(id); }, ms));
};`;
  let worker: Worker;
  try {
    worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  } catch {
    return null;
  }
  const waiting = new Map<number, { fn: () => void; ms: number; fallback?: ReturnType<typeof globalThis.setTimeout> }>();
  let next = 1;
  let dead = false;
  const scheduleFallback = (id: number, entry: { fn: () => void; ms: number; fallback?: ReturnType<typeof globalThis.setTimeout> }) => {
    entry.fallback = globalThis.setTimeout(() => {
      waiting.delete(id);
      entry.fn();
    }, entry.ms);
  };
  const fallbackAll = () => {
    if (dead) return;
    dead = true;
    for (const [id, entry] of waiting) scheduleFallback(id, entry);
  };
  worker.onerror = fallbackAll;
  worker.onmessageerror = fallbackAll;
  worker.onmessage = (e: MessageEvent<number>) => {
    const entry = waiting.get(e.data);
    waiting.delete(e.data);
    entry?.fn();
  };
  return {
    setTimeout(fn, ms) {
      const id = next++;
      const delay = Math.max(0, ms);
      const entry = { fn, ms: delay };
      waiting.set(id, entry);
      if (dead) scheduleFallback(id, entry);
      else worker.postMessage([id, delay]);
      return id;
    },
    clearTimeout(handle) {
      if (typeof handle !== 'number') return;
      const entry = waiting.get(handle);
      if (!entry) return;
      waiting.delete(handle);
      if (entry.fallback !== undefined) globalThis.clearTimeout(entry.fallback);
      if (!dead) worker.postMessage([handle, null]);
    },
  };
}
