// Finding the timer: try each serial port with each timer model's way of
// asking "who are you?" until one answers.

import { TimerDevice, TimerEvents } from './engine.ts';
import type { TimerFlags } from './flags.ts';
import { LinePort } from './line-port.ts';
import type { RawPort, TimerIoLog } from './line-port.ts';
import { PROFILES } from './profiles.ts';
import type { Profile } from './profiles.ts';

export interface ProbeOptions {
  /** The ports to try, in order */
  ports: string[];
  /** Only this model (by key); otherwise every model that can be asked who it is */
  profileKey?: string;
  open: (port: string, params: Profile['params']) => Promise<RawPort>;
  flags: TimerFlags;
  log: (line: string) => void;
  io: TimerIoLog;
  /** Checked between tries: stop looking */
  cancelled?: () => boolean;
}

/** The profiles to try: the chosen one, or every one with a prober. */
export function profilesToTry(profileKey?: string): Profile[] {
  if (profileKey) return PROFILES.filter((p) => p.key === profileKey);
  return PROFILES.filter((p) => p.prober);
}

/** Finds the timer and sets it up; null if no port answered. */
export async function findTimer(o: ProbeOptions): Promise<TimerDevice | null> {
  const profiles = profilesToTry(o.profileKey);
  for (const port of o.ports) {
    for (const profile of profiles) {
      if (o.cancelled?.()) return null;
      let raw: RawPort;
      try {
        raw = await o.open(port, profile.params);
      } catch (err) {
        o.log(`timer: can't open ${port}: ${(err as Error).message}`);
        break;  // next port
      }
      const events = new TimerEvents();
      events.onError = (err) => o.log(`timer: ${(err as Error).stack ?? err}`);
      const device = new TimerDevice(new LinePort(raw, o.flags, o.io), profile, o.flags, events, (line) => o.log(`timer: ${line}`));
      try {
        if (await device.probe()) {
          o.log(`timer: found ${profile.name} on ${port}${device.identifier ? ` (${device.identifier})` : ''}`);
          await device.setUp();
          return device;
        }
      } catch (err) {
        o.log(`timer: probing ${port} for ${profile.name}: ${(err as Error).message}`);
      }
      await device.close().catch(() => {});
    }
  }
  return null;
}
