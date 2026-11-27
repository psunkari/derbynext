// The timer's messages to the race (timer-message: HELLO, IDENTIFIED,
// STARTED, FINISHED, HEARTBEAT, MALFUNCTION, FLAGS) and the race's reply.
// Shared by the server and the /timer page.

import type { FinishedHeat } from './engine.ts';
import type { TimerFlags } from './flags.ts';

/** A message's fields, in order. */
export type Fields = [string, string][];

/** What the server tells the timer after each message. */
export interface TimerReply {
  /** False when the message was refused (code, message): not authorized, not understood, results not wanted. */
  ok: boolean;
  code?: string;
  message?: string;
  /** Another timer program (its user agent) is already talking to the server. */
  competing?: string;
  /** Stage this heat: lane-mask has a bit for each lane with a car (lane 1 is bit 0). */
  'heat-ready'?: { 'lane-mask': number; class: string; round: number; roundid: number; heat: number; lanes: number };
  /** Abandon the staged or running heat. */
  abort?: true;
  /** Start the race now (for timers with a remote start). */
  'remote-start'?: true;
  /** Whether to send the timer's log to the server. */
  'remote-log': boolean;
  /** Settings chosen on the server: flags, the serial port, the timer device. */
  'assign-flags'?: { flag: string; value: string }[];
  'assign-port'?: string;
  'assign-device'?: string;
  /** Send a FLAGS message (the timer's settings) again. */
  query?: true;
}
/** The FINISHED message for a heat: lane<n>=time, place<n>=place; 9.9999 for a car with no time. */
export function finishedMessage(heat: FinishedHeat, flags: TimerFlags): Fields {
  const fields: Fields = [['message', 'FINISHED'], ['roundid', String(heat.roundid)], ['heat', String(heat.heat)]];
  heat.lanes.forEach((r, i) => {
    if (!r) return;
    fields.push([`lane${i + 1}`, r.time === '' || Number(r.time) === 0 ? '9.9999' : r.time]);
    if (r.place && !flags.bool('ignore-place')) fields.push([`place${i + 1}`, String(r.place)]);
  });
  return fields;
}
