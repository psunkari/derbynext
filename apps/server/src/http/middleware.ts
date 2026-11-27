// Session, permission, and database middleware helpers for typed routes.

import type { IncomingMessage } from 'node:http';
import type { AppContext, SessionInfo } from '../app-context.ts';
import { raceKey } from '../app-context.ts';
import { Settings } from '../db/settings.ts';
import { TypedDb } from '../db/typed-db.ts';
import { raceDb } from '../db/race-db.ts';

export interface SessionMiddlewareResult {
  session: SessionInfo;
  setCookies: string[];
}

export async function loadSession(app: AppContext, req: IncomingMessage): Promise<SessionMiddlewareResult> {
  const { info, setCookies } = await app.session(req);
  return { session: info, setCookies };
}

export function hasPermission(session: SessionInfo, permissionBit: number): boolean {
  return (session.permissions & permissionBit) !== 0;
}

export interface DatabaseContext {
  db: TypedDb;
  settings: Settings;
}

export async function openSessionDatabase(session: SessionInfo): Promise<DatabaseContext | null> {
  const dbPath = raceKey(session.connection);
  if (!session.configured || !dbPath) return null;
  const db = await raceDb(dbPath);
  return {
    db,
    settings: await Settings.load(db),
  };
}
