// What calls receive and send: a form body's fields, and a reply's values as JSON.

import { EmptyObject, JsonFloat } from './derbynet-json.ts';

/** A form-urlencoded body's fields (the last of a repeated name wins). */
export function parseForm(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(body)) if (k !== '') out.set(k, v);
  return out;
}

/** A reply's values as JSON: JsonFloat and Map as plain values, EmptyObject as {}. */
export function replyJson(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof JsonFloat) return Number.isFinite(v.value) ? v.value : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(replyJson);
  if (v instanceof EmptyObject) return {};
  const entries: [string, unknown][] = v instanceof Map ? [...v].map(([k, x]) => [String(k), x])
    : Object.entries(v as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [k, x] of entries) out[k] = replyJson(x);
  return out;
}
