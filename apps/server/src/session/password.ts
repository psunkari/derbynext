// Password hashing and verification using Node's built-in crypto.scrypt.
// Empty passwords (used by the anonymous role and non-interactive roles like
// Timer in default configs) are preserved as "" rather than hashed.

import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const KEY_LEN = 32;
const PREFIX = 'scrypt:';

export function hashPassword(plain: string): string {
  if (plain === '') return '';
  const salt = randomBytes(16);
  const derived = scryptSync(plain, salt, KEY_LEN);
  return `${PREFIX}${salt.toString('hex')}:${derived.toString('hex')}`;
}

export function verifyPassword(input: string, stored: string): boolean {
  if (stored === '') return input === '';
  if (!stored.startsWith(PREFIX)) return false;
  const parts = stored.slice(PREFIX.length).split(':');
  if (parts.length !== 2) return false;
  const [saltHex, hashHex] = parts;
  if (!saltHex || !hashHex) return false;
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    if (salt.length === 0 || expected.length !== KEY_LEN) return false;
    const actual = scryptSync(input, salt, KEY_LEN);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Non-blocking scrypt verification for HTTP login handlers so live race traffic isn't stalled. */
export async function verifyPasswordAsync(input: string, stored: string): Promise<boolean> {
  if (stored === '') return input === '';
  if (!stored.startsWith(PREFIX)) return false;
  const parts = stored.slice(PREFIX.length).split(':');
  if (parts.length !== 2) return false;
  const [saltHex, hashHex] = parts;
  if (!saltHex || !hashHex) return false;
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    if (salt.length === 0 || expected.length !== KEY_LEN) return false;
    const actual = (await scryptAsync(input, salt, KEY_LEN)) as Buffer;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function isPasswordHash(stored: string): boolean {
  return stored === '' || stored.startsWith(PREFIX);
}
