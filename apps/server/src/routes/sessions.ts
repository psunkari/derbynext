// Signing in (as a role, or out as the "" role), the roles for the timer's
// role chooser, and this browser's choice of what a barcode scan does.

import { hosted } from '../db/race-db.ts';
import { rolePasswordsHosted } from '../accounts/race-access.ts';
import type { AppContext } from '../app-context.ts';
import { action, field, query, refuse } from '../calls/define.ts';
import { clientIp, rateLimiter } from '../http/rate-limit.ts';
import { verifyPasswordAsync } from '../session/password.ts';
import { Permission } from '../session/permissions.ts';

function formatLocalDateTime(t: number, timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(t * 1000)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/** date(DATE_ISO8601): e.g. 2026-11-18T19:30:00-0800 */
export function iso8601(t: number, timeZone: string): string {
  const local = formatLocalDateTime(t, timeZone).replace(' ', 'T');
  const asUtc = Date.parse(local + 'Z') / 1000;
  const offset = Math.round((asUtc - t) / 60);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`;
}

/** The calls that need the installation (its roles). */
export function sessionCalls(app: AppContext) {
  const roleLogin = action({
    name: 'role.login',
    input: { name: field.textOr(''), password: field.textOr('') },
    async run({ updateSession, session, req }, { name, password }) {
      if (name !== '' && hosted() && !rolePasswordsHosted()) refuse('hosted', 'Sign in with your account: role passwords are off here.', {}, 403);
      const role = (await app.environment()).roles.find((r) => r.name === name);
      if (!role) refuse('role', `No such role: ${name}`, {}, 404);
      if (role.passwordHash !== '' && !await verifyPasswordAsync(password, role.passwordHash)) {
        const lim = rateLimiter.allow('role-login-fail', clientIp(req), 25, 15 * 60_000);
        if (!lim.ok) refuse('rate-limit', 'Too many failed login attempts. Please wait a bit and try again.', {}, 429);
        refuse('login', 'Incorrect password', {}, 401);
      }
      if (role.passwordHash === '' && password !== '') refuse('login', 'Incorrect password', {}, 401);
      const hasPassword = password !== '' && password !== '0';
      await updateSession({
        rotateSession: name !== '',
        write: {
          permissions: role.permissions,
          // Signing out also ends set-up mode
          ...(name === '' ? { setting_up: undefined } : {}),
          role: hasPassword ? name : undefined,
        },
      });
      return {
        timecheck: iso8601(Math.floor(Date.now() / 1000), session.timezone),
        ...(hasPassword ? { role: name } : {}),
      };
    },
  });

  const roleList = query({
    name: 'role.list',
    input: {},
    async run() {
      const env = await app.environment();
      return { roles: env.roles.map((r) => ({ name: r.name, 'timer-message': r.permissions & Permission.TimerMessage })) };
    },
  });

  return [roleLogin, roleList] as const;
}

/** What a barcode scan on the Check-In page does, kept for this browser's session. */
export const barcodeAction = action({
  name: 'checkin.barcode-action',
  permission: Permission.CheckInRacers,
  input: { scan: field.oneOf(['locate', 'checkin', 'racer-photo', 'car-photo']) },
  async run({ updateSession }, input) {
    await updateSession({ write: { 'barcode-action': input.scan } });
  },
});
