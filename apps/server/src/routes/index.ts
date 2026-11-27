// The registry of the race's calls (POST /api/actions/<name>, GET /api/queries/<name>).

import type { AppContext } from '../app-context.ts';
import { Registry } from '../calls.ts';
import { allCalls } from '../calls/catalog.ts';
import { registerCalls } from '../calls/define.ts';
import { registerSetup } from './setup.ts';
import { snapshotPutHandler } from './snapshot-put.ts';
import { registerSnapshot } from './snapshot.ts';
import { timerMessageHandler } from './timer-message.ts';

export interface RouteServices {
  app?: AppContext;
  log?: (line: string) => void;
}

export function buildRegistry({ app, log }: RouteServices): Registry {
  const registry = new Registry();
  if (!app) return registry;

  registry.register('action', 'timer-message', timerMessageHandler(app, log));
  registry.register('action', 'snapshot.put', snapshotPutHandler(app));

  registerSetup(registry, app);
  registerSnapshot(registry, app);
  registerCalls(registry, app, allCalls(app));

  return registry;
}
