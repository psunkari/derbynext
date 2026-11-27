// Tokens in QR codes: a phone scanning the check-in page's code may check
// racers in for an hour without logging in; other pages (the finish line)
// sign their own tokens with a purpose, so one can't stand in for another.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Settings } from '../db/settings.ts';

const MIN_SALT_LEN = 32;

/** The race's token salt (32 random bytes, base64url), made the first time it's needed. */
async function salt(settings: Settings): Promise<string> {
  const known = settings.get('token-salt');
  if (known !== undefined && known.length >= MIN_SALT_LEN) return known;
  if (known !== undefined) {
    // Rotate legacy short salts (security fix plan 0.6)
    const fresh = randomBytes(32).toString('base64url');
    await settings.set('token-salt', fresh);
    return fresh;
  }
  return settings.getOrCreate('token-salt', () => randomBytes(32).toString('base64url'), (v) => v.length >= MIN_SALT_LEN);
}

async function signature(settings: Settings, expiration: number, purpose = ''): Promise<string> {
  return createHmac('sha256', await salt(settings))
    .update(purpose ? `${purpose}:${expiration}` : String(expiration))
    .digest('base64url')
    .slice(0, 22);
}

function sameSignature(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** "<expiry minute>.<signature>", good for `minutes`. */
export async function mobileCheckinToken(settings: Settings, minutes = 60, now = Date.now()): Promise<string> {
  const expiration = Math.floor(now / 60000) + minutes;
  return `${expiration}.${await signature(settings, expiration)}`;
}

export async function validMobileCheckinToken(settings: Settings, token: string, now = Date.now()): Promise<boolean> {
  const dot = token.indexOf('.');
  if (dot < 0) return false;
  const expiration = Number(token.slice(0, dot));
  if (!Number.isInteger(expiration) || expiration <= Math.floor(now / 60000)) return false;
  return sameSignature(await signature(settings, expiration), token.slice(dot + 1));
}

/** A token for one purpose (e.g. "finish"), good for `minutes`. */
export async function purposeToken(settings: Settings, purpose: string, minutes = 12 * 60, now = Date.now()): Promise<string> {
  const expiration = Math.floor(now / 60000) + minutes;
  return `${expiration}.${await signature(settings, expiration, purpose)}`;
}

export async function validPurposeToken(settings: Settings, purpose: string, token: string, now = Date.now()): Promise<boolean> {
  const dot = token.indexOf('.');
  if (dot < 0) return false;
  const expiration = Number(token.slice(0, dot));
  if (!Number.isInteger(expiration) || expiration <= Math.floor(now / 60000)) return false;
  return sameSignature(await signature(settings, expiration, purpose), token.slice(dot + 1));
}
