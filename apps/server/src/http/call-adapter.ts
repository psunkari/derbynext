// Runs a TypedHandler for a call: reads the action's form body (urlencoded,
// or multipart for files) and the query's parameters, opens the session's
// race, records actions in the race log, and turns the result into a
// CallReply (see replyJson).

import { NO_RACE, notReadyMessage } from '../db/schema.ts';
import type { AppContext } from '../app-context.ts';
import type { CallHandler, CallReply } from '../calls.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { recordAction } from '../domain/racers.ts';
import { SESSION_COOKIE } from '../session/node-sessions.ts';
import { hasPermission, loadSession, openSessionDatabase } from './middleware.ts';
import { parseMultipart } from './multipart.ts';
import type { UploadedFile } from './multipart.ts';
import { parseForm, replyJson } from './wire.ts';
import type { TypedHandler, TypedResult } from './typed-handler.ts';

const NOT_LOGGED = new Set(['role.login', 'vote.cast', 'replay.message']);

export interface CallAdapterOptions {
  ready?: (db: TypedDb, request: { post: Map<string, string>; get: URLSearchParams; files: Map<string, UploadedFile> }) => boolean | Promise<boolean>;
  acceptsFiles?: boolean;
}

/** A reply's top-level values. */
export function replyValues(values: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values ?? {})) out[k] = replyJson(v);
  return out;
}

/** A TypedResult as a call's reply. */
export function replyFor(result: TypedResult): CallReply {
  if (result.ok) return { ok: true, values: replyValues(result.data) };
  return { ok: false, code: result.code, message: result.description || result.code, values: replyValues(result.extra) };
}

export function callAdapter(app: AppContext, handler: TypedHandler, options: CallAdapterOptions = {}): CallHandler {
  return async ({ call, req, body: raw }): Promise<CallReply | null> => {
    let post = new Map<string, string>();
    let files = new Map<string, UploadedFile>();

    if (call.kind === 'action') {
      const type = (req.headers['content-type'] ?? '').toLowerCase();
      if (options.acceptsFiles && type.startsWith('multipart/form-data')) {
        const parsed = parseMultipart(raw, req.headers['content-type']!);
        if (!parsed) return null;
        post = parsed.fields;
        files = parsed.files;
      } else {
        if (type !== '' && !type.startsWith('application/x-www-form-urlencoded')) return null;
        post = parseForm(raw.toString('utf8'));
      }
    }

    const form = post;
    const { session, setCookies } = await loadSession(app, req);
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) return { ok: false, ...NO_RACE, values: {}, setCookies };
    const { db, settings } = dbCtx;
    const get = new URL(req.url ?? '/', 'http://x').searchParams;
    if (options.ready && !await options.ready(db, { post, get, files })) {
      return { ok: false, ...await notReadyMessage(db), values: {}, setCookies };
    }

    if (call.kind === 'action' && !NOT_LOGGED.has(call.name)) {
      // The action's name comes from the address (a multipart form may not
      // carry it, or may name another)
      const logged: Record<string, unknown> = {};
      if (!form.has('action')) logged.action = call.name;
      for (const [k, v] of form) logged[k] = k === 'action' ? call.name : k === 'password' ? '...' : v;
      await recordAction(db, logged);
    }

    const result: TypedResult = await handler({
        db,
        settings,
        session,
        post,
        form,
        get,
        files,
        req,
        hasPermission: (bit) => hasPermission(session, bit),
        updateSession: async (changes) => {
          const id = session.session_id;
          const cookie = id ? `${SESSION_COOKIE}=${id}` : req.headers.cookie;
          const updated = await app.updateSession(req, cookie, changes);
          session.session_id = updated.info.session_id;
          for (const c of updated.setCookies) {
            const idx = setCookies.findIndex((x) => x.startsWith(`${SESSION_COOKIE}=`));
            if (idx >= 0) setCookies[idx] = c;
            else setCookies.push(c);
          }
          return updated.info;
        },
    });
    return { ...replyFor(result), setCookies };
  };
}
