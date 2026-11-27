// What a call's handler gets (TypedContext) and gives back (TypedResult):
// the plumbing under calls/define.ts.

import type { IncomingMessage } from 'node:http';
import type { SessionChanges, SessionInfo } from '../app-context.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import type { UploadedFile } from './multipart.ts';

export type TypedResult<T extends Record<string, unknown> = Record<string, unknown>> =
  | {
      ok: true;
      status?: number;
      data?: T;
    }
  | {
      ok: false;
      status: number;
      code: string;
      description: string;
      extra?: Record<string, unknown>;
    };

export function ok<T extends Record<string, unknown>>(data?: T, status = 200): TypedResult<T> {
  return { ok: true, status, data };
}

export function fail(status: number, code: string, description: string, extra?: Record<string, unknown>): TypedResult {
  return { ok: false, status, code, description, extra };
}

export interface TypedContext {
  db: TypedDb;
  settings: Settings;
  session: SessionInfo;
  post: Map<string, string>;
  form: Map<string, string>;
  get: URLSearchParams;
  files: Map<string, UploadedFile>;
  req: IncomingMessage;
  hasPermission(bit: number): boolean;
  updateSession(changes: SessionChanges): Promise<SessionInfo>;
}

export type TypedHandler<T extends Record<string, unknown> = Record<string, unknown>> = (
  ctx: TypedContext,
) => TypedResult<T> | Promise<TypedResult<T>>;
