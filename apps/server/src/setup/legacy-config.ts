// Reads DerbyNet's configuration files (config-database.inc, config-roles.inc),
// which are small PHP scripts: variable assignments of strings, numbers,
// booleans, arrays and permission constants joined with |, plus the line that
// opens the database. People edit them by hand, so comments and either array
// syntax are fine; anything else is reported rather than guessed at.

export type ConfigValue = string | number | boolean | null | ConfigArray;
export interface ConfigArray { entries: [string | number, ConfigValue][] }

export interface ConfigScript {
  /** $name = value; assignments, in order (the last one wins). */
  vars: Map<string, ConfigValue>;
  /** The arguments of `new PDO(...)` assigned to $db, if the script opens a database. */
  pdo?: ConfigValue[];
}


type Token =
  | { t: 'var'; v: string }
  | { t: 'str'; v: string }
  | { t: 'num'; v: number }
  | { t: 'id'; v: string }
  | { t: 'op'; v: string };

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  // Only the PHP between <?php and ?> counts.
  let inPhp = false;
  while (i < src.length) {
    if (!inPhp) {
      const open = src.indexOf('<?php', i);
      if (open < 0) break;
      i = open + 5;
      inPhp = true;
      continue;
    }
    const c = src[i]!;
    if (src.startsWith('?>', i)) { inPhp = false; i += 2; continue; }
    if (/\s/.test(c)) { ++i; continue; }
    if (c === '#' || src.startsWith('//', i)) {
      while (i < src.length && src[i] !== '\n' && !src.startsWith('?>', i)) ++i;
      continue;
    }
    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let v = '';
      ++i;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\' && i + 1 < src.length) {
          const n = src[i + 1]!;
          if (c === "'") {
            v += n === "'" || n === '\\' ? n : '\\' + n;
          } else {
            const esc: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', $: '$', '0': '\0', v: '\v', f: '\f', e: '\x1b' };
            v += esc[n] ?? '\\' + n;
          }
          i += 2;
        } else {
          if (c === '"' && src[i] === '$') throw new Error('variables inside double-quoted strings are not supported');
          v += src[i++];
        }
      }
      ++i;
      tokens.push({ t: 'str', v });
      continue;
    }
    let m = /^\$([A-Za-z_]\w*)/.exec(src.slice(i, i + 200));
    if (m) { tokens.push({ t: 'var', v: m[1]! }); i += m[0].length; continue; }
    m = /^(0x[0-9a-fA-F]+|\d+(\.\d+)?)/.exec(src.slice(i, i + 50));
    if (m) { tokens.push({ t: 'num', v: Number(m[1]) }); i += m[0].length; continue; }
    m = /^[A-Za-z_\\][\w\\]*(::\w+)?/.exec(src.slice(i, i + 200));
    if (m) { tokens.push({ t: 'id', v: m[0] }); i += m[0].length; continue; }
    const op = ['=>', '->', '::'].find((o) => src.startsWith(o, i)) ?? c;
    tokens.push({ t: 'op', v: op });
    i += op.length;
  }
  return tokens;
}

/**
 * Evaluates a DerbyNet config script. constants gives the values of the
 * named constants it may use (permission names).
 */
export function readConfigScript(src: string, constants: Readonly<Record<string, number>>,
  /** Whether new PDO(...) with these arguments succeeds; when it doesn't, PHP's exception ends the script there. */
  opens: (args: ConfigValue[]) => boolean = () => true): ConfigScript {
  const tokens = tokenize(src);
  let p = 0;
  const vars = new Map<string, ConfigValue>();
  let pdo: ConfigValue[] | undefined;
  const peek = (): Token | undefined => tokens[p];
  const isOp = (v: string): boolean => peek()?.t === 'op' && peek()!.v === v;
  const expect = (v: string): void => {
    if (!isOp(v)) throw new Error(`expected "${v}" but found ${JSON.stringify(peek()?.v ?? 'the end')}`);
    ++p;
  };

  const array = (close: string): ConfigArray => {
    const entries: [string | number, ConfigValue][] = [];
    let next = 0;
    while (!isOp(close)) {
      const first = expr();
      let key: string | number;
      let value: ConfigValue;
      if (isOp('=>')) {
        ++p;
        value = expr();
        key = typeof first === 'number' ? first : typeof first === 'boolean' ? Number(first)
          : /^(0|-?[1-9]\d*)$/.test(String(first)) ? Number(first) : String(first ?? '');
        if (typeof key === 'number' && key >= next) next = key + 1;
      } else {
        key = next++;
        value = first;
      }
      const existing = entries.findIndex(([k]) => k === key);
      if (existing >= 0) entries[existing]![1] = value;
      else entries.push([key, value]);
      if (isOp(',')) ++p;
      else break;
    }
    expect(close);
    return { entries };
  };

  const primary = (): ConfigValue => {
    const tok = tokens[p++];
    if (!tok) throw new Error('unexpected end of file');
    if (tok.t === 'str') return tok.v;
    if (tok.t === 'num') return tok.v;
    if (tok.t === 'var') {
      if (!vars.has(tok.v)) throw new Error(`$${tok.v} is used before it is set`);
      return vars.get(tok.v)!;
    }
    if (tok.t === 'op') {
      if (tok.v === '-') {
        const v = primary();
        if (typeof v !== 'number') throw new Error('"-" before something other than a number');
        return -v;
      }
      if (tok.v === '(') {
        const v = expr();
        expect(')');
        return v;
      }
      if (tok.v === '[') return array(']');
      throw new Error(`unexpected "${tok.v}"`);
    }
    const id = tok.v.toLowerCase();
    if (id === 'true') return true;
    if (id === 'false') return false;
    if (id === 'null') return null;
    if (id === 'array') {
      expect('(');
      return array(')');
    }
    if (Object.hasOwn(constants, tok.v)) return constants[tok.v]!;
    throw new Error(`unknown name ${tok.v}`);
  };

  /** Concatenation and bitwise or, left to right (all DerbyNet's files use). */
  const expr = (): ConfigValue => {
    let v = primary();
    while (isOp('|') || isOp('.') || isOp('+')) {
      const op = tokens[p++]!.v;
      const w = primary();
      if (op === '.') v = String(v ?? '') + String(w ?? '');
      else if (op === '|') v = Number(v) | Number(w);
      else v = Number(v) + Number(w);
    }
    return v;
  };

  /** Skips to the end of the statement (for calls whose effects don't matter here). */
  const skipStatement = (): void => {
    let depth = 0;
    while (p < tokens.length) {
      const tok = tokens[p++]!;
      if (tok.t === 'op' && (tok.v === '(' || tok.v === '[')) ++depth;
      else if (tok.t === 'op' && (tok.v === ')' || tok.v === ']')) --depth;
      else if (tok.t === 'op' && tok.v === ';' && depth <= 0) return;
    }
  };

  while (p < tokens.length) {
    const tok = peek()!;
    if (tok.t === 'op' && tok.v === ';') { ++p; continue; }
    if (tok.t === 'var' && tokens[p + 1]?.t === 'op' && tokens[p + 1]!.v === '=') {
      p += 2;
      if (peek()?.t === 'id' && String(peek()!.v).toLowerCase() === 'new') {
        ++p;
        const cls = tokens[p++];
        expect('(');
        const args: ConfigValue[] = [];
        while (!isOp(')')) {
          args.push(expr());
          if (isOp(',')) ++p;
          else break;
        }
        expect(')');
        if (cls?.v === 'PDO') {
          if (!opens(args)) break;
          if (tok.v === 'db') pdo = args;
        }
        vars.set(tok.v, true);
      } else {
        vars.set(tok.v, expr());
      }
      skipStatement();
      continue;
    }
    // $db->setAttribute(...), require_once(...), and the like
    skipStatement();
  }
  return { vars, ...(pdo ? { pdo } : {}) };
}

/** An array's value by key, or undefined. */
export function entry(a: ConfigValue | undefined, key: string): ConfigValue | undefined {
  if (!a || typeof a !== 'object') return undefined;
  return a.entries.find(([k]) => String(k) === key)?.[1];
}
