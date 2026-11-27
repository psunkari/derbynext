// Lightweight typed HTTP router and response helpers for DerbyNext.

import type { IncomingMessage, ServerResponse } from 'node:http';

export class BodyTooLargeError extends Error {
  constructor() {
    super('Request body too large.');
  }
}

export interface HttpContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  readBody(limitBytes?: number): Promise<Buffer>;
}

export type RouteHandler = (ctx: HttpContext) => boolean | void | Promise<boolean | void>;
export type Middleware = (ctx: HttpContext, next: () => Promise<void>) => void | Promise<void>;

/**
 * JSON for a reply. A promise anywhere in the value is a missed await (it
 * would go out as {}), so it fails loudly instead.
 */
export function toJson(value: unknown, space?: number): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Promise) throw new Error('A reply holds a promise: a missing await');
    return v;
  }, space);
}

export function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string | string[]> = {}): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-derbynext-route': 'node',
    ...headers,
  });
  res.end(toJson(value, 2) + '\n');
}

export function sendText(res: ServerResponse, status: number, text: string, contentType = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'content-type': contentType, 'x-derbynext-route': 'node' });
  res.end(text);
}

export function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=UTF-8', 'x-derbynext-route': 'node' });
  res.end(body);
}

export function readRequestBody(req: IncomingMessage, limitBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

interface RouteEntry {
  method: string | '*';
  match: (pathname: string) => boolean;
  handler: RouteHandler;
}

export class Router {
  readonly #middlewares: Middleware[] = [];
  readonly #routes: RouteEntry[] = [];
  readonly #maxBodyBytes: number;

  constructor(maxBodyBytes = 64 * 1024 * 1024) {
    this.#maxBodyBytes = maxBodyBytes;
  }

  use(middleware: Middleware): this {
    this.#middlewares.push(middleware);
    return this;
  }

  get(path: string, handler: RouteHandler): this {
    this.#routes.push({ method: 'GET', match: (p) => p === path, handler });
    return this;
  }

  post(path: string, handler: RouteHandler): this {
    this.#routes.push({ method: 'POST', match: (p) => p === path, handler });
    return this;
  }

  all(match: string | ((pathname: string) => boolean), handler: RouteHandler): this {
    const matcher = typeof match === 'string' ? (p: string) => p === match : match;
    this.#routes.push({ method: '*', match: matcher, handler });
    return this;
  }

  async dispatch(req: IncomingMessage, res: ServerResponse, fallback: RouteHandler): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://derbynext.local');
    const method = (req.method ?? 'GET').toUpperCase();
    const ctx: HttpContext = {
      req,
      res,
      url,
      method,
      readBody: (limit = this.#maxBodyBytes) => readRequestBody(req, limit),
    };

    const runRoutes = async (): Promise<void> => {
      for (const route of this.#routes) {
        if (route.method !== '*' && route.method !== method) continue;
        if (!route.match(url.pathname)) continue;
        const handled = await route.handler(ctx);
        if (handled !== false) return;
      }
      await fallback(ctx);
    };

    let idx = 0;
    const next = async (): Promise<void> => {
      if (idx < this.#middlewares.length) {
        const mw = this.#middlewares[idx++]!;
        await mw(ctx, next);
      } else {
        await runRoutes();
      }
    };
    await next();
  }
}
