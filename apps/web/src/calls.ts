// The race's calls, checked against their definitions on the server
// (apps/server/src/calls/catalog.ts): act() for actions, ask() for queries.

import type { ActionName, CallTypes, QueryName } from '../../server/src/calls/catalog.ts';
import { action, query, type ApiValue } from './ui.ts';

export type { CallTypes };
export type Reply<N extends keyof CallTypes> = CallTypes[N]['reply'];

/** Runs an action; resolves with its reply, or throws an ApiError when it refuses. */
export async function act<N extends ActionName>(name: N, input: CallTypes[N]['input'] | FormData): Promise<Reply<N>> {
  return (await action(name, input as Record<string, ApiValue> | FormData)) as unknown as Reply<N>;
}

/** Asks a query; resolves with its reply, or throws an ApiError when it refuses. */
export async function ask<N extends QueryName>(name: N, input: CallTypes[N]['input'] = {} as CallTypes[N]['input']): Promise<Reply<N>> {
  return (await query(name, input as Record<string, string | number | undefined>)) as unknown as Reply<N>;
}
