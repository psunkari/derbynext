// The timer's settings ("flags"): the ones DerbyNet's timer software offered
// that still apply. The timer sends them to the server (a FLAGS message) and
// Settings → Timer shows them; a change comes back as an assign-flags reply.

export type FlagValue = boolean | number | string;

interface FlagSpec {
  name: string;
  value: FlagValue;
  description: string;
}

const SPECS: FlagSpec[] = [
  { name: 'ignore-place', value: false, description: 'Discard any place indications from timer' },
  { name: 'delay-reset-after-race', value: 10, description: 'How long after race over before timer will be reset, default 10s.' },
  { name: 'remote-start-starts-heat', value: false, description: 'Triggering a remote start gets counted as the start of the heat for DNFs' },
  {
    name: 'newline-expected-ms', value: 200,
    description: 'After this many milliseconds, assume an unterminated line from the timer is complete (0 = wait forever).',
  },
  { name: 'min-gate-time', value: 500, description: 'Ignore gate transitions shorter than <milliseconds>' },
  { name: 'no-gate-watcher', value: false, description: "Disable interrogation of timer's gate state." },
  { name: 'reset-after-start', value: 11, description: 'Reset timer <nsec> seconds after heat start, default 11.  Set 0 for never.' },
  { name: 'skip-enhanced-format', value: false, description: "Don't attempt enhanced format command for FastTrack timers" },
  { name: 'fasttrack-automatic-gate-release', value: false, description: 'FastTrack light tree and automatic gate release installed' },
  { name: 'fasttrack-disable-laser-reset', value: false, description: 'FastTrack disable laser reset (LR) command' },
  { name: 'debug-io', value: false, description: 'Enable debugging for low-level serial communication' },
];

export class TimerFlags {
  readonly #values = new Map<string, FlagValue>(SPECS.map((s) => [s.name, s.value]));

  bool(name: string): boolean { return this.#values.get(name) === true; }
  num(name: string): number { return Number(this.#values.get(name) ?? 0); }

  /** Sets a flag from the server's text ("true", "500"); unknown names are ignored. */
  assign(name: string, text: string): boolean {
    const spec = SPECS.find((s) => s.name === name);
    if (!spec) return false;
    if (typeof spec.value === 'boolean') this.#values.set(name, text === 'true' || text === '1');
    else if (typeof spec.value === 'number') {
      const n = Number.parseInt(text, 10);
      if (!Number.isFinite(n)) return false;
      this.#values.set(name, n);
    } else this.#values.set(name, text);
    return true;
  }

  /** The FLAGS message's fields: flag-<name>=<type>:<value> and desc-<name>. */
  messageFields(): [string, string][] {
    const fields: [string, string][] = [];
    for (const spec of SPECS) {
      const v = this.#values.get(spec.name)!;
      const type = typeof v === 'boolean' ? 'bool' : typeof v === 'number' ? 'int' : 'string';
      fields.push([`flag-${spec.name}`, `${type}:${String(v)}`], [`desc-${spec.name}`, spec.description]);
    }
    return fields;
  }
}
