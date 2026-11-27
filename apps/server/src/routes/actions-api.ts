// The race's actions and queries as a JSON API for DerbyNext's pages:
//
//   POST /api/actions/<name>   JSON object, or a form (urlencoded, or
//                              multipart for files)
//   GET  /api/queries/<name>?<parameters>
//
// The handlers are DerbyNet's actions and queries, by DerbyNet's names,
// with their permission checks and history entries.
// Replies are JSON: {"ok": true, ...values} or, with a 4xx status,
// {"ok": false, "code": ..., "message": ..., ...values}; a few queries answer
// with a file (a snapshot).

import type { IncomingMessage } from 'node:http';
import { BodyTooLargeError, sendJson } from '../http/router.ts';
import type { Router } from '../http/router.ts';
import { statusFor } from '../calls.ts';
import type { Call, Registry } from '../calls.ts';
import type { ChangeFeed } from '../live/change-feed.ts';
import { isQuietAction } from '../live/change-feed.ts';

const ACTIONS = '/api/actions/';
const QUERIES = '/api/queries/';
const NAME = /^[a-z0-9][a-z0-9.-]*$/i;

type Field = string | number | boolean | null | undefined | Field[] | { [key: string]: Field };

/** A JSON object as the handlers' fields: lists and objects as their JSON text, true/false as 1/0. */
export function formFields(values: Record<string, Field>): URLSearchParams {
  const out = new URLSearchParams();
  const add = (key: string, v: Field) => {
    if (v === undefined || v === null) return;
    if (typeof v === 'object') {
      out.append(key, JSON.stringify(v));
    } else if (typeof v === 'boolean') {
      out.append(key, v ? '1' : '0');
    } else {
      out.append(key, String(v));
    }
  };
  for (const [k, v] of Object.entries(values)) add(k, v);
  return out;
}

/** The request as the handlers read it. */
function asHandlerRequest(req: IncomingMessage, url: string, contentType: string | undefined): IncomingMessage {
  const headers = { ...req.headers };
  if (contentType === undefined) delete headers['content-type'];
  else headers['content-type'] = contentType;
  return Object.create(req, { url: { value: url }, headers: { value: headers } }) as IncomingMessage;
}

export function registerActionsApi(router: Router, registry: Registry, changes?: ChangeFeed,
  log: (line: string) => void = () => {}): void {
  const run = async (call: Call, req: IncomingMessage, body: Buffer,
    res: Parameters<typeof sendJson>[0]) => {
    const handler = registry.get(call.kind, call.name);
    if (!handler) {
      sendJson(res, 404, { ok: false, code: 'unrecognized', message: `There's no ${call.kind} called ${call.name}.` });
      return;
    }
    let reply: Awaited<ReturnType<typeof handler>>;
    try {
      reply = await handler({ call, req, body });
    } catch (err) {
      log(`api ${call.kind}:${call.name} failed: ${(err as Error).stack ?? err}`);
      sendJson(res, 500, { ok: false, code: 'derbynext-error', message: (err as Error).message });
      return;
    }
    if (!reply) {
      sendJson(res, 400, { ok: false, code: 'unsupported', message: `DerbyNext can't do this ${call.kind} here: ${call.name}` });
      return;
    }
    const headers: Record<string, string | string[]> = {};
    if (reply.setCookies?.length) headers['set-cookie'] = reply.setCookies;
    if ('file' in reply) {
      headers['content-type'] = reply.file.contentType;
      headers['cache-control'] = 'no-store';
      if (reply.file.filename) headers['content-disposition'] = `attachment; filename="${reply.file.filename}"`;
      res.writeHead(200, headers);
      res.end(reply.file.body);
    } else if (reply.ok) {
      sendJson(res, 200, { ok: true, ...reply.values }, headers);
    } else {
      sendJson(res, statusFor(reply.code), { ok: false, code: reply.code, message: reply.message, ...reply.values }, headers);
    }
    if (call.kind === 'action' && changes && !isQuietAction(call.name, body)) changes.publish(call.name);
  };

  router.all((p) => p.startsWith(ACTIONS), async (ctx) => {
    const { req, res, url } = ctx;
    const name = decodeURIComponent(url.pathname.slice(ACTIONS.length));
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'method', message: 'Use POST for actions.' });
      return;
    }
    if (!NAME.test(name)) {
      sendJson(res, 404, { ok: false, code: 'unrecognized', message: 'No such action.' });
      return;
    }
    let raw: Buffer;
    try {
      raw = await ctx.readBody();
    } catch (err) {
      if (!(err instanceof BodyTooLargeError)) throw err;
      sendJson(res, 413, { ok: false, code: 'too-large', message: 'Request body too large.' });
      return;
    }
    const type = (req.headers['content-type'] ?? '').toLowerCase();
    let body: Buffer;
    let contentType: string | undefined;
    if (type.startsWith('multipart/form-data')) {
      body = raw;
      contentType = req.headers['content-type'];
    } else if (type.startsWith('application/x-www-form-urlencoded')) {
      // The timer software and shell scripts post forms; the action's name
      // comes from the address (a form's own "action" field is replaced).
      // (The pairs are kept as sent, so values decode exactly as before.)
      const pairs = raw.toString('utf8').split('&').filter((pair) => pair !== '' && pair.split('=')[0] !== 'action');
      body = Buffer.from([`action=${encodeURIComponent(name)}`, ...pairs].join('&'), 'utf8');
      contentType = 'application/x-www-form-urlencoded';
    } else {
      let values: Record<string, Field> = {};
      if (raw.length > 0) {
        try {
          const parsed = JSON.parse(raw.toString('utf8')) as unknown;
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
          values = parsed as Record<string, Field>;
        } catch {
          sendJson(res, 400, { ok: false, code: 'invalid-json', message: 'Send the action\'s values as a JSON object.' });
          return;
        }
      }
      const form = formFields({ action: name, ...values });
      body = Buffer.from(form.toString(), 'utf8');
      contentType = 'application/x-www-form-urlencoded';
    }
    await run({ kind: 'action', name }, asHandlerRequest(req, `/api/actions/${encodeURIComponent(name)}`, contentType), body, res);
  });

  router.get('/api/queries', ({ res }) => {
    sendJson(res, 200, { ok: true, queries: registry.list().filter((k) => k.startsWith('query:')).map((k) => k.slice(6)) });
  });

  router.all((p) => p.startsWith(QUERIES), async ({ req, res, url }) => {
    const name = decodeURIComponent(url.pathname.slice(QUERIES.length));
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, code: 'method', message: 'Use GET for queries.' });
      return;
    }
    if (!NAME.test(name)) {
      sendJson(res, 404, { ok: false, code: 'unrecognized', message: 'No such query.' });
      return;
    }
    const params = new URLSearchParams(url.searchParams);
    params.delete('query');
    const handlerUrl = `/api/queries/${encodeURIComponent(name)}${params.size ? `?${params}` : ''}`;
    await run({ kind: 'query', name }, asHandlerRequest(req, handlerUrl, undefined), Buffer.alloc(0), res);
  });
}
