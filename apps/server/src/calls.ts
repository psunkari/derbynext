// The race's actions and queries (DerbyNet's calls, by DerbyNet's names),
// which routes/actions-api.ts serves as
//   POST /api/actions/<action>  and  GET /api/queries/<query>.

import type { IncomingMessage } from 'node:http';

export type CallKind = 'action' | 'query';

export interface Call {
  kind: CallKind;
  name: string;
}

export interface CallContext {
  call: Call;
  /** For actions, the request with a form body (urlencoded or multipart); for queries, its parameters are in the URL. */
  req: IncomingMessage;
  body: Buffer;
}

/** A downloaded file (a snapshot, say) rather than a JSON reply. */
export interface CallFile {
  contentType: string;
  body: string | Buffer;
  filename?: string;
}

/**
 * What a call answers: {"ok": true, ...values}, or (sent with a 4xx status;
 * see statusFor) {"ok": false, "code", "message", ...values}, or a file.
 */
export type CallReply = (
  | { ok: true; values?: Record<string, unknown> }
  | { ok: false; code: string; message: string; values?: Record<string, unknown> }
  | { file: CallFile }
) & { setCookies?: string[] };

/** Answers a call; null means it can't be done this way ("unsupported"). */
export type CallHandler = (ctx: CallContext) => CallReply | null | Promise<CallReply | null>;

/** The HTTP status for a refusal's code. */
export function statusFor(code: string): number {
  if (code === 'notauthorized' || code === 'permission') return 403;
  if (code === 'unrecognized') return 404;
  if (code === 'unsupported') return 400;
  return 409;
}

export class Registry {
  #handlers = new Map<string, CallHandler>();

  register(kind: CallKind, name: string, handler: CallHandler): this {
    const key = `${kind}:${name}`;
    if (this.#handlers.has(key)) throw new Error(`Duplicate handler for ${key}`);
    this.#handlers.set(key, handler);
    return this;
  }

  get(kind: CallKind, name: string): CallHandler | undefined {
    return this.#handlers.get(`${kind}:${name}`);
  }

  /** e.g. ["action:timer-message", "query:poll.coordinator"] */
  list(): string[] {
    return [...this.#handlers.keys()].sort();
  }
}
