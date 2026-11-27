// Shared devices at a hosted race: the screens and tablets that show kiosk
// pages, the laptop running the Browser Timer, and photo stations. Nobody signs
// in on them; instead each is paired once:
//
// 1. The device opens /<slug>/pair. It gets a token in a cookie (for that race
//    only) and shows a short code, good for 10 minutes.
// 2. An Owner or Coordinator types the code on the Devices page, says what the
//    device is for (display, timer or photo station) and names it.
// 3. The device's token now pairs it: it can do its job and nothing else. It
//    stays paired until unpaired, or 30 days without being used.
//
// Only hashes of the tokens are stored, in the server's own tables.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Pool } from 'pg';
import { serverPool } from '../db/race-db.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import type { Account } from './accounts.ts';

export const DEVICE_COOKIE = 'derbynext_device';
export const PAIRING_CODE_MS = 10 * 60_000;
export const DEVICE_IDLE_MS = 30 * 24 * 3600_000;
const TOUCH_EVERY_MS = 3600_000;

export type DeviceKind = 'display' | 'timer' | 'photo';
export const DEVICE_KINDS: readonly DeviceKind[] = ['display', 'timer', 'photo'];
export const isDeviceKind = (kind: unknown): kind is DeviceKind => DEVICE_KINDS.includes(kind as DeviceKind);
export const DEVICE_KIND_NAME: Record<DeviceKind, string> = { display: 'Display', timer: 'Timer', photo: 'Photo station' };

export interface Device { id: number; kind: DeviceKind; name: string }
export interface DeviceListing extends Device { pairedBy: string; created: Date; touched: Date }

/** Letters and digits that can't be mistaken for each other (no 0/O, 1/I/L). */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
export const validToken = (token: string | null | undefined): token is string => !!token && /^[A-Za-z0-9_-]{20,100}$/.test(token);

/** A code as typed: spaces and dashes dropped, in capitals. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '');
}

function newCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

export type PairingState =
  | { state: 'waiting'; code: string; expires: Date }
  | { state: 'paired'; device: Device };

export class Devices {
  readonly #pool: () => Promise<Pool>;

  constructor(pool: () => Promise<Pool> = serverPool) {
    this.#pool = pool;
  }

  async #q<T = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<T[]> {
    return (await (await this.#pool()).query(sql, values)).rows as T[];
  }

  /**
   * Where this device stands at the race: paired (its token pairs it), or
   * waiting with a code to show. A device with no token, or whose code ran
   * out, gets a new code; the token to keep is returned when it's new.
   */
  async pairingState(raceId: number, token: string | null | undefined): Promise<PairingState & { token?: string }> {
    if (validToken(token)) {
      const device = await this.deviceAt(raceId, token);
      if (device) return { state: 'paired', device };
      const waiting = (await this.#q<{ code: string; expires: Date }>(
        `SELECT code, expires FROM ${DATA_SCHEMA}.device_pairings WHERE token_hash = $1 AND race_id = $2 AND device_id IS NULL AND expires > now()`,
        [hash(token), raceId]))[0];
      if (waiting) return { state: 'waiting', code: waiting.code, expires: waiting.expires };
    }
    const fresh = newToken();
    const code = newCode();
    const expires = new Date(Date.now() + PAIRING_CODE_MS);
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.device_pairings WHERE expires < now() - interval '1 day'`);
    await this.#q(`INSERT INTO ${DATA_SCHEMA}.device_pairings (token_hash, race_id, code, expires) VALUES ($1, $2, $3, $4)`,
      [hash(fresh), raceId, code, expires]);
    return { state: 'waiting', code, expires, token: fresh };
  }

  /** Pairs the device showing this code at the race; null if no device there shows it (or it ran out). */
  async pair(raceId: number, code: string, kind: DeviceKind, name: string, by: Account): Promise<Device | null> {
    const pool = await this.#pool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const waiting = (await client.query<{ token_hash: string }>(
        `SELECT token_hash FROM ${DATA_SCHEMA}.device_pairings WHERE race_id = $1 AND code = $2 AND device_id IS NULL AND expires > now()
         ORDER BY expires DESC LIMIT 1 FOR UPDATE`, [raceId, normalizeCode(code)])).rows[0];
      if (!waiting) {
        await client.query('ROLLBACK');
        return null;
      }
      const row = (await client.query<{ device_id: string }>(
        `INSERT INTO ${DATA_SCHEMA}.devices (token_hash, race_id, kind, name, paired_by) VALUES ($1, $2, $3, $4, $5) RETURNING device_id`,
        [waiting.token_hash, raceId, kind, name.trim(), by.id])).rows[0]!;
      await client.query(`UPDATE ${DATA_SCHEMA}.device_pairings SET device_id = $2 WHERE token_hash = $1`, [waiting.token_hash, row.device_id]);
      await client.query('COMMIT');
      return { id: Number(row.device_id), kind, name: name.trim() };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** The device this token pairs at the race, or null (unknown, unpaired, another race's, or 30 days unused). */
  async deviceAt(raceId: number, token: string | null | undefined): Promise<Device | null> {
    if (!validToken(token)) return null;
    const row = (await this.#q<{ device_id: string; kind: DeviceKind; name: string; touched: Date }>(
      `SELECT device_id, kind, name, touched FROM ${DATA_SCHEMA}.devices WHERE token_hash = $1 AND race_id = $2 AND touched > $3`,
      [hash(token), raceId, new Date(Date.now() - DEVICE_IDLE_MS)]))[0];
    if (!row) return null;
    if (Date.now() - row.touched.getTime() > TOUCH_EVERY_MS) {
      await this.#q(`UPDATE ${DATA_SCHEMA}.devices SET touched = now() WHERE device_id = $1`, [row.device_id]);
    }
    return { id: Number(row.device_id), kind: row.kind, name: row.name };
  }

  /** The race's devices still paired, most recently used first. */
  async list(raceId: number): Promise<DeviceListing[]> {
    const rows = await this.#q<{ device_id: string; kind: DeviceKind; name: string; by: string | null; created: Date; touched: Date }>(
      `SELECT d.device_id, d.kind, d.name, COALESCE(NULLIF(a.name, ''), a.email::text) AS by, d.created, d.touched FROM ${DATA_SCHEMA}.devices d
       LEFT JOIN ${DATA_SCHEMA}.accounts a ON a.account_id = d.paired_by
       WHERE d.race_id = $1 AND d.touched > $2 ORDER BY d.touched DESC, d.device_id DESC`, [raceId, new Date(Date.now() - DEVICE_IDLE_MS)]);
    return rows.map((r) => ({ id: Number(r.device_id), kind: r.kind, name: r.name, pairedBy: r.by ?? '', created: r.created, touched: r.touched }));
  }

  /** Unpairs a device: its token stops working at once. What it was, or null if it wasn't paired there. */
  async unpair(raceId: number, deviceId: number): Promise<Device | null> {
    const row = (await this.#q<{ kind: DeviceKind; name: string }>(
      `DELETE FROM ${DATA_SCHEMA}.devices WHERE race_id = $1 AND device_id = $2 RETURNING kind, name`, [raceId, deviceId]))[0];
    return row ? { id: deviceId, kind: row.kind, name: row.name } : null;
  }
}
