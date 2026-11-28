// Messages between the replay camera and its viewers (WebRTC signaling) when
// there's no websocket server: send one, or collect those waiting.

import { action, field, refuse, ReplySink } from '../calls/define.ts';
import { hosted } from '../db/race-db.ts';
import { currentSchema, tableExists } from '../db/schema.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { runSqlScript } from '../engine/sql-script.ts';
import { jsonCompact, jsonDecode } from '../http/wire-json.ts';
import { Permission } from '../session/permissions.ts';

const SIGNAL_PERM = Permission.ControlRace | Permission.TimerMessage | Permission.PresentAwards | Permission.ViewRaceResults;

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function sendMessage(db: TypedDb, recipient: string, message: string): Promise<void> {
  const isEmpty = recipient === '' || recipient === '0';
  await db.run('INSERT INTO MessageQueue(recipient, expiration, message) VALUES(:recipient, :expiration, :message)', {
    recipient,
    expiration: nowSeconds() + (isEmpty ? 1 : 15),
    message,
  });
}

/** message: a JSON object (naming its recipient) or plain text, with recipient as its own field. */
export const messageSend = action({
  name: 'message.send',
  ready: currentSchema,
  input: { message: field.textOr(''), recipient: field.optText() },
  async run({ db, hasPermission }, input) {
    if (hosted() && !hasPermission(SIGNAL_PERM)) refuse('notauthorized', 'Not authorized', {}, 403);
    if (!await tableExists(db, 'MessageQueue')) await runSqlScript(db, 'message-queue-table', new ReplySink());
    let message: unknown = null;
    try { message = JSON.parse(input.message); } catch { /* plain text */ }
    if (message && typeof message === 'object' && !Array.isArray(message) && input.recipient === undefined) {
      const recipient = (message as Record<string, unknown>).recipient;
      await sendMessage(db, typeof recipient === 'string' ? recipient : '', jsonCompact(message));
    } else {
      await sendMessage(db, input.recipient ?? '', input.message);
    }
    await db.run('DELETE FROM MessageQueue WHERE expiration < :now', { now: nowSeconds() });
  },
});

/** The messages waiting for recipient (and those for everyone). */
export const messageRetrieve = action({
  name: 'message.retrieve',
  ready: currentSchema,
  input: { recipient: field.textOr('') },
  async run({ db, hasPermission }, { recipient }) {
    if (hosted() && !hasPermission(SIGNAL_PERM)) refuse('notauthorized', 'Not authorized', {}, 403);
    if (!await tableExists(db, 'MessageQueue')) return { messages: [] };
    await db.run('DELETE FROM MessageQueue WHERE expiration < :now', { now: nowSeconds() });
    const messages: unknown[] = [];
    const delivered: number[] = [];
    for (const row of await db.all<{ msgid: number; recipient: string | null; message: string }>(
      "SELECT msgid, recipient, message FROM MessageQueue WHERE recipient = :recipient OR recipient = '' ORDER BY expiration, msgid",
      { recipient },
    )) {
      if (row.recipient && row.recipient !== '0') delivered.push(row.msgid);
      messages.push(jsonDecode(row.message));
    }
    for (const msgid of delivered) await db.run('DELETE FROM MessageQueue WHERE msgid = :msgid', { msgid });
    return { messages };
  },
});

export const messageCalls = [messageSend, messageRetrieve] as const;
