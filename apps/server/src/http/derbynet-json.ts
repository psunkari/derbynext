// JSON text as DerbyNet wrote it (PHP's json_encode), for what it stored in
// the database (the race log, messages, rescheduling) and for exports, so
// DerbyNet's databases read and write the same.

const NUMERIC = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;
const INT_STRING = /^\s*[+-]?\d+\s*$/;

function isNumericWire(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  return typeof v === 'string' && NUMERIC.test(v);
}

function escapeLineTerminators(s: string): string {
  return s.replace(new RegExp('\\u2028', 'g'), '\\u2028').replace(new RegExp('\\u2029', 'g'), '\\u2029');
}

export class JsonFloat {
  readonly value: number;
  constructor(value: number) { this.value = value; }
}

/** An empty stdClass, so jsonPretty prints `{}` instead of `[]`. */
export class EmptyObject {}

export function jsonEncode(v: unknown): string {
  return escapeLineTerminators(JSON.stringify(v))
    .replace(/\//g, '\\/')
    .replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function jsonEncodeUnescaped(v: unknown): string {
  return escapeLineTerminators(JSON.stringify(v, (_k, x: unknown) => (x instanceof Map ? Object.fromEntries(x) : x)));
}

function jsonFloat(x: number): string {
  if (!Number.isFinite(x)) return '0';
  if (x === 0) return Object.is(x, -0) ? '-0' : '0';
  const [mant, expStr] = x.toExponential().split('e');
  const exp = Number(expStr);
  if (exp < -4 || exp >= 17) {
    return `${mant.includes('.') ? mant : mant + '.0'}e${exp < 0 ? '-' : '+'}${Math.abs(exp)}`;
  }
  const negative = mant.startsWith('-');
  const digits = mant.replace('-', '').replace('.', '');
  let out: string;
  if (exp < 0) out = '0.' + '0'.repeat(-exp - 1) + digits;
  else if (digits.length <= exp + 1) out = digits + '0'.repeat(exp + 1 - digits.length);
  else out = digits.slice(0, exp + 1) + '.' + digits.slice(exp + 1);
  return (negative ? '-' : '') + out;
}

export function jsonEncodeScalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v instanceof JsonFloat) return jsonFloat(v.value);
  if (typeof v === 'number') return Number.isSafeInteger(v) && !Object.is(v, -0) ? String(v) : jsonFloat(v);
  return jsonEncode(String(v));
}

export function jsonPretty(v: unknown, indent = ''): string {
  const inner = indent + '    ';
  if (v === null || v === undefined) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v instanceof JsonFloat) return jsonFloat(v.value);
  if (typeof v === 'number') return Number.isSafeInteger(v) && !Object.is(v, -0) ? String(v) : jsonFloat(v);
  if (typeof v === 'string') {
    if (isNumericWire(v)) {
      return INT_STRING.test(v) && Number.isSafeInteger(Number(v)) ? String(Number(v)) : jsonFloat(Number(v));
    }
    return jsonEncode(v);
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    return '[\n' + v.map((x) => inner + jsonPretty(x, inner)).join(',\n') + '\n' + indent + ']';
  }
  if (v instanceof EmptyObject) return '{}';
  if (v instanceof Map) {
    if (v.size === 0) return '[]';
    return '{\n' + [...v].map(([k, x]) => `${inner}${jsonEncode(String(k))}: ${jsonPretty(x, inner)}`).join(',\n') + '\n' + indent + '}';
  }
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length === 0) return '[]';
  return '{\n' + entries.map(([k, x]) => `${inner}${jsonEncode(k)}: ${jsonPretty(x, inner)}`).join(',\n') + '\n' + indent + '}';
}


export function jsonDecode(s: string): unknown {
  let i = 0;
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  const fail = (): never => { throw new SyntaxError('bad json'); };
  const value = (): unknown => {
    ws();
    const c = s[i];
    if (c === '{') {
      i++;
      const m = new Map<string, unknown>();
      ws();
      if (s[i] === '}') { i++; return new EmptyObject(); }
      for (;;) {
        ws();
        if (s[i] !== '"') fail();
        const k = string();
        ws();
        if (s[i++] !== ':') fail();
        m.set(k, value());
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i++] === '}') return m;
        fail();
      }
    }
    if (c === '[') {
      i++;
      const a: unknown[] = [];
      ws();
      if (s[i] === ']') { i++; return a; }
      for (;;) {
        a.push(value());
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i++] === ']') return a;
        fail();
      }
    }
    if (c === '"') return string();
    for (const [lit, v] of [['true', true], ['false', false], ['null', null]] as const) {
      if (s.startsWith(lit, i)) { i += lit.length; return v; }
    }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i));
    if (!m) fail();
    i += m![0].length;
    const n = Number(m![0]);
    return m![2] || m![3] || !Number.isSafeInteger(n) ? new JsonFloat(n) : n;
  };
  const string = (): string => {
    i++;
    let out = '';
    for (;;) {
      if (i >= s.length) fail();
      const c = s[i++];
      if (c === '"') return out;
      if (c !== '\\') { out += c; continue; }
      const e = s[i++];
      if (e === 'u') {
        const hex = s.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else {
        const map: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (!(e in map)) fail();
        out += map[e];
      }
    }
  };
  try {
    const out = value();
    ws();
    return i === s.length ? out : null;
  } catch {
    return null;
  }
}

export function jsonAssocRoundTrip(s: string): string {
  const toArrays = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(toArrays);
    if (v instanceof EmptyObject) return [];
    if (v instanceof JsonFloat) return v;
    if (v instanceof Map) {
      const keys = [...v.keys()];
      if (keys.every((k, i) => k === String(i))) return [...v.values()].map(toArrays);
      return new Map([...v].map(([k, x]) => [k, toArrays(x)]));
    }
    return v;
  };
  const encode = (v: unknown): string => {
    if (Array.isArray(v)) return '[' + v.map(encode).join(',') + ']';
    if (v instanceof Map) return '{' + [...v].map(([k, x]) => jsonEncode(k) + ':' + encode(x)).join(',') + '}';
    return jsonEncodeScalar(v);
  };
  return encode(toArrays(jsonDecode(s)));
}

export interface JsonFlags {
  numericCheck?: boolean;
  unescapedSlashes?: boolean;
  hexTag?: boolean;
  hexAmp?: boolean;
  hexQuot?: boolean;
  hexApos?: boolean;
  pretty?: boolean;
}

export function jsonFormat(v: unknown, flags: JsonFlags = {}): string {
  const string = (s: string): string => {
    let out = escapeLineTerminators(JSON.stringify(s))
      .replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    if (!flags.unescapedSlashes) out = out.replace(/\//g, '\\/');
    if (flags.hexTag) out = out.replace(/</g, '\\u003C').replace(/>/g, '\\u003E');
    if (flags.hexAmp) out = out.replace(/&/g, '\\u0026');
    if (flags.hexApos) out = out.replace(/'/g, '\\u0027');
    if (flags.hexQuot) out = '"' + out.slice(1, -1).replace(/\\"/g, '\\u0022') + '"';
    return out;
  };
  const list = (items: string[], indent: string, open: string, close: string): string => {
    if (!flags.pretty) return open + items.join(',') + close;
    const inner = indent + '    ';
    return open + '\n' + items.map((i) => inner + i).join(',\n') + '\n' + indent + close;
  };
  const sep = flags.pretty ? ': ' : ':';
  const enc = (x: unknown, indent: string): string => {
    const inner = indent + '    ';
    if (x === null || x === undefined) return 'null';
    if (x === true) return 'true';
    if (x === false) return 'false';
    if (x instanceof JsonFloat) return jsonFloat(x.value);
    if (typeof x === 'number') return Number.isSafeInteger(x) && !Object.is(x, -0) ? String(x) : jsonFloat(x);
    if (typeof x === 'string') {
      if (flags.numericCheck && isNumericWire(x)) {
        return INT_STRING.test(x) && Number.isSafeInteger(Number(x)) ? String(Number(x)) : jsonFloat(Number(x));
      }
      return string(x);
    }
    if (Array.isArray(x)) return x.length === 0 ? '[]' : list(x.map((y) => enc(y, inner)), indent, '[', ']');
    if (x instanceof EmptyObject) return '{}';
    const entries: [string, unknown][] = x instanceof Map ? [...x].map(([k, y]) => [String(k), y])
      : Object.entries(x as Record<string, unknown>);
    if (entries.length === 0) return '[]';
    return list(entries.map(([k, y]) => string(k) + sep + enc(y, inner)), indent, '{', '}');
  };
  return enc(v, '');
}

export function jsonCompact(v: unknown, flags: JsonFlags = {}): string {
  return jsonFormat(v, { ...flags, pretty: false });
}

