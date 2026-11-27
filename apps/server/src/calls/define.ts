// How a call is written: what it is called, who may make it, the input it
// reads, and a function that returns its reply or refuses.
//
//   export const pass = action({
//     name: 'racer.pass',
//     permission: Permission.CheckInRacers,
//     input: { racer: field.id(), value: field.bool(true) },
//     run({ db }, { racer, value }) { ...; return { details }; },
//   });
//
// The input arrives as a form or a JSON object (see http/call-adapter.ts);
// each field reads its text. A call refuses by throwing refuse(code, message).
// The pages call these with act() and ask() (apps/web/src/calls.ts), which
// check the name, input and reply against the definitions (calls/catalog.ts).

import type { AppContext } from '../app-context.ts';
import type { CallHandler, CallKind, Registry } from '../calls.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { callAdapter } from '../http/call-adapter.ts';
import { logEvent } from '../domain/race-events.ts';
import type { UploadedFile } from '../http/multipart.ts';
import { fail, ok } from '../http/typed-handler.ts';
import type { TypedContext } from '../http/typed-handler.ts';

// ---- Input fields ----

/** Reads one input value from its text (undefined when it wasn't sent). */
export interface Field<T, Optional extends boolean = false> {
  readonly optional: Optional;
  read(raw: string | undefined, key: string): T;
}

function fieldOf<T>(read: (raw: string | undefined, key: string) => T): Field<T, false> {
  return { optional: false, read };
}
function optionalOf<T>(read: (raw: string | undefined, key: string) => T): Field<T, true> {
  return { optional: true, read };
}

const INT = /^\s*[+-]?\d+\s*$/;

function asInt(raw: string, key: string): number {
  if (!INT.test(raw)) refuse('bad-input', `${key} should be a whole number, not "${raw}"`);
  return Number.parseInt(raw, 10);
}
function asNumber(raw: string, key: string): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n)) refuse('bad-input', `${key} should be a number, not "${raw}"`);
  return n;
}
function asBool(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'off' && v !== 'no';
}
function missing(key: string): never {
  return refuse('missing-input', `${key} is needed`);
}

export const field = {
  /** A record's id: a whole number, required. */
  id: () => fieldOf((raw, key) => (raw === undefined || raw === '' ? missing(key) : asInt(raw, key))),
  /** A whole number; the fallback when not sent (or empty). */
  int: (fallback: number) => fieldOf((raw, key) => (raw === undefined || raw.trim() === '' ? fallback : asInt(raw, key))),
  /** A whole number, or undefined. */
  optInt: () => optionalOf<number | undefined>((raw, key) => (raw === undefined || raw.trim() === '' ? undefined : asInt(raw, key))),
  /** A number, or undefined. */
  optNumber: () => optionalOf<number | undefined>((raw, key) => (raw === undefined || raw.trim() === '' ? undefined : asNumber(raw, key))),
  /** Text, required (may be empty). */
  text: () => fieldOf((raw, key) => (raw === undefined ? missing(key) : raw)),
  /** Text; the fallback when not sent. */
  textOr: (fallback: string) => fieldOf((raw) => raw ?? fallback),
  /** Text, or undefined. */
  optText: () => optionalOf<string | undefined>((raw) => raw),
  /** On or off ("1", "true", "on" or a JSON true); the fallback when not sent. */
  bool: (fallback: boolean) => fieldOf((raw) => (raw === undefined ? fallback : asBool(raw))),
  /** One of a few words. */
  oneOf: <const W extends string>(words: readonly W[], fallback?: W) => fieldOf((raw, key): W => {
    if ((raw === undefined || raw === '') && fallback !== undefined) return fallback;
    if (raw === undefined) return missing(key);
    if (!(words as readonly string[]).includes(raw)) refuse('bad-input', `${key} should be one of ${words.join(', ')}`);
    return raw as W;
  }),
  /** A JSON value (sent as JSON text in a form, or as a list or object in a JSON body). */
  json: <T = unknown>() => optionalOf<T | undefined>((raw, key) => {
    if (raw === undefined || raw === '') return undefined;
    try { return JSON.parse(raw) as T; } catch { return refuse('bad-input', `${key} should be JSON`); }
  }),
};

export type Fields = Record<string, Field<unknown, boolean>>;

/** What the call's run() receives. */
export type InputOf<S extends Fields> = { [K in keyof S]: S[K] extends Field<infer T, boolean> ? T : never };

type OptionalKeys<S extends Fields> = { [K in keyof S]: S[K] extends Field<unknown, true> ? K : never }[keyof S];
type Wire<T> = T extends number ? number | string : T extends boolean ? boolean | 0 | 1 | '0' | '1' : T;
/** What the page sends: required fields, and the optional ones (and any field with a fallback) as optional. */
export type SentInput<S extends Fields> =
  & { [K in Exclude<keyof S, OptionalKeys<S>>]?: Wire<InputOf<S>[K]> }
  & { [K in OptionalKeys<S>]?: Wire<Exclude<InputOf<S>[K], undefined>> };

// ---- Refusals ----

/** A call saying no, with a code the page can test and a message for people. */
export class Refusal extends Error {
  readonly code: string;
  readonly extra: Record<string, unknown>;
  readonly status: number | undefined;
  constructor(code: string, message: string, extra: Record<string, unknown> = {}, status?: number) {
    super(message);
    this.code = code;
    this.extra = extra;
    this.status = status;
  }
}

export function refuse(code: string, message: string, extra: Record<string, unknown> = {}, status?: number): never {
  throw new Refusal(code, message, extra, status);
}

export function notAuthorized(): never {
  return refuse('notauthorized', 'Not authorized -- please see race coordinator.', {}, 403);
}

// ---- Calls ----

export interface RunContext extends Omit<TypedContext, 'input' | 'post' | 'form' | 'get' | 'files'> {
  files: Map<string, UploadedFile>;
  /** Every value sent, by name, for a call whose fields aren't known ahead (queueid_3=1, say). */
  raw: ReadonlyMap<string, string>;
  /** Says what happened, for the Race Log page (domain/race-events.ts); written only if the call succeeds. */
  log(text: string, heat?: string): void;
}

export interface CallDef<K extends CallKind = CallKind, N extends string = string, S extends Fields = Fields, O = unknown> {
  readonly kind: K;
  readonly name: N;
  /** Who may make the call: any one of these permission bits. Left out, anyone may. */
  readonly permission?: number;
  /** When the call can be made at all (the race's tables are there, say). */
  readonly ready?: (db: TypedDb) => boolean | Promise<boolean>;
  /** Whether the call takes uploaded files (a multipart form). */
  readonly files?: boolean;
  readonly input: S;
  run(ctx: RunContext, input: InputOf<S>): O | Promise<O>;
}

type Spec<N extends string, S extends Fields, O> = Omit<CallDef<CallKind, N, S, O>, 'kind'>;

/** A call that changes the race (POST /api/actions/<name>). */
export function action<const N extends string, S extends Fields, O extends object | void>(spec: Spec<N, S, O>): CallDef<'action', N, S, O> {
  return { ...spec, kind: 'action' };
}

/** A call that only reads (GET /api/queries/<name>). */
export function query<const N extends string, S extends Fields, O extends object>(spec: Spec<N, S, O>): CallDef<'query', N, S, O> {
  return { ...spec, kind: 'query' };
}

/** Reads a call's input from its form, or for a query its address. */
export function readInput<S extends Fields>(fields: S, values: (key: string) => string | undefined): InputOf<S> {
  const out: Record<string, unknown> = {};
  for (const [key, f] of Object.entries(fields)) out[key] = f.read(values(key), key);
  return out as InputOf<S>;
}

/** The call as the registry serves it. */
export function handlerFor(app: AppContext, def: CallDef): CallHandler {
  return callAdapter(app, async (ctx) => {
    try {
      if (def.permission !== undefined && !ctx.hasPermission(def.permission)) notAuthorized();
      const input = readInput(def.input, (key) => ctx.post.get(key) ?? ctx.get.get(key) ?? undefined);
      const raw = new Map([...ctx.get, ...ctx.post]);
      const { db, settings, session, files, req, hasPermission, updateSession } = ctx;
      const events: [string, string][] = [];
      const log = (text: string, heat = '') => { events.push([text, heat]); };
      const reply = await def.run({ db, settings, session, files, req, hasPermission, updateSession, raw, log }, input);
      for (const [text, heat] of events) await logEvent(db, text, heat);
      return ok((reply ?? {}) as Record<string, unknown>);
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      return fail(err.status ?? 409, err.code, err.message, err.extra);
    }
  }, {
    ready: def.ready ? (db) => def.ready!(db) : undefined,
    acceptsFiles: def.files,
  });
}

export function registerCalls(registry: Registry, app: AppContext, defs: readonly CallDef[]): void {
  for (const def of defs) registry.register(def.kind, def.name, handlerFor(app, def));
}

/**
 * For race logic that reports as it goes (domain/racing.ts, domain/playlist.ts):
 * collects what it sets, and refuses with the last failure it reported.
 */
export class ReplySink {
  readonly values: Record<string, unknown> = {};
  #failure: { code: string; message: string } | null = null;
  set(key: string, value: unknown): void { this.values[key] = value; }
  failure(code: string, message: string): void { this.#failure = { code, message }; }
  /** Clears a failure reported earlier (a later step that worked). */
  success(): void { this.#failure = null; }
  /** The values set, or the refusal if a failure was reported. */
  reply(): Record<string, unknown> {
    if (this.#failure) refuse(this.#failure.code, this.#failure.message, this.values);
    return this.values;
  }
}
