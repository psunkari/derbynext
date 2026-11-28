// Simple in-memory sliding-window rate limiter for abuse-sensitive endpoints
// (/account/link, /account/google/callback, /account/new-race, /people/invite, /pair).

import type { IncomingMessage, ServerResponse } from 'node:http';
import { hosted } from '../db/race-db.ts';

interface BucketEntry {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  readonly #buckets = new Map<string, BucketEntry>();

  /** Checks whether `key` is within `max` requests per `windowMs`. */
  allow(bucket: string, key: string, max: number, windowMs: number, now = Date.now()): { ok: boolean; retryAfterSec: number } {
    if (this.#buckets.size > 10_000) this.#prune(now);
    const k = `${bucket}:${key}`;
    const entry = this.#buckets.get(k);
    if (!entry || now >= entry.resetAt) {
      this.#buckets.set(k, { count: 1, resetAt: now + windowMs });
      return { ok: true, retryAfterSec: 0 };
    }
    if (entry.count >= max) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    }
    entry.count++;
    return { ok: true, retryAfterSec: 0 };
  }

  /** Resets all buckets (used in tests). */
  clear(): void {
    this.#buckets.clear();
  }

  #prune(now: number): void {
    for (const [k, v] of this.#buckets) {
      if (now >= v.resetAt) this.#buckets.delete(k);
    }
  }
}

export const rateLimiter = new RateLimiter();

/** Extracts the client IP (respecting X-Forwarded-For only when behind a proxy). */
export function clientIp(req: IncomingMessage): string {
  if (hosted() || process.env.DERBYNEXT_TRUST_PROXY === '1') {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff[xff.length - 1] : xff;
    if (raw) {
      const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Sends HTTP 429 Too Many Requests with Retry-After. */
export function sendRateLimited(res: ServerResponse, retryAfterSec: number): void {
  res.writeHead(429, {
    'content-type': 'text/plain; charset=utf-8',
    'retry-after': String(retryAfterSec),
  });
  res.end('Too many requests. Please wait a bit and try again.\n');
}
