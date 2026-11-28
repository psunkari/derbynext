// Who a request is at a hosted race: the signed-in account (its cookie is
// for the whole site) and that account's role at this race. The role decides
// the request's permissions there; with none, the person gets what anyone
// gets at that race. The local version's role passwords are off when hosted
// (tests turn them back on with DERBYNEXT_HOSTED_ROLE_PASSWORDS=1).
// A paired device (accounts/devices.ts) adds what its job needs.

import type { IncomingMessage } from 'node:http';
import { raceIdForSlug } from '../db/race-db.ts';
import { currentRace } from '../http/race-context.ts';
import { cookieValue } from '../session/node-sessions.ts';
import { Permission } from '../session/permissions.ts';
import { ACCOUNT_COOKIE, type Account, Accounts, defaultMailer, type RaceRole } from './accounts.ts';
import { DEVICE_COOKIE, type Device, type DeviceKind, Devices } from './devices.ts';
import { helpingAt } from './site-admin.ts';

let instance: Accounts | null = null;

/** This server's accounts (SmtpMailer, ResendMailer, or LogMailer via defaultMailer()). */
export function hostedAccounts(): Accounts {
  instance ??= new Accounts(defaultMailer());
  return instance;
}

let devices: Devices | null = null;

/** This server's paired devices. */
export function hostedDevices(): Devices {
  devices ??= new Devices();
  return devices;
}

/**
 * What each kind of device may do, the local role it acts as (so pages treat
 * it as signed in), and the page it opens once paired.
 */
export const DEVICE_JOB: Record<DeviceKind, { permissions: number; role: string; page: string }> = {
  // A screen may show live race displays and the currently revealed award (not unrevealed winners or presenter controls)
  display: { permissions: Permission.ViewRaceResults, role: '', page: 'kiosk' },
  timer: { permissions: Permission.TimerMessage, role: 'Timer', page: 'timer' },
  photo: { permissions: Permission.PhotoUpload, role: 'Photo', page: 'mcheckin' },
};

/** The kiosk address a paired display goes by on the Screens page. */
export const deviceKioskAddress = (device: Device) => `device-${device.id}`;

/** Tests only: role passwords working in a hosted race. */
export function rolePasswordsHosted(): boolean {
  return process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS === '1';
}

/** The local role whose permissions each race role has. */
export const LOCAL_ROLE: Record<RaceRole, string> = { owner: 'RaceCoordinator', coordinator: 'RaceCoordinator', crew: 'RaceCrew' };

export interface RaceAccess {
  raceId: number;
  /** The signed-in account, and its role here (null: none). */
  account: Account | null;
  role: RaceRole | null;
  /** The device this browser is paired as here, if it is one. */
  device: Device | null;
  /** A site admin helping here as its Owner ("Open as Owner"), not by a role of their own. */
  helping?: boolean;
}

/** Who this request is at the hosted race it's for; null if it isn't for a hosted race. */
export async function accessAtRace(req: IncomingMessage): Promise<RaceAccess | null> {
  const race = currentRace();
  if (!race) return null;
  const raceId = await raceIdForSlug(race.slug);
  if (raceId === null) return null;
  const accounts = hostedAccounts();
  const account = await accounts.sessionAccount(cookieValue(req.headers.cookie, ACCOUNT_COOKIE));
  let role = account ? await accounts.roleAt(account, raceId) : null;
  // A site admin helping here acts as an Owner (their own role, if higher, is the same)
  const helping = !!account && role !== 'owner' && await helpingAt(account, raceId);
  if (helping) role = 'owner';
  const device = await hostedDevices().deviceAt(raceId, cookieValue(req.headers.cookie, DEVICE_COOKIE));
  return { raceId, account, role, device, ...(helping ? { helping } : {}) };
}

/** Whether this access may manage the race's devices (and see who has a role). */
export const runsRace = (access: RaceAccess | null): access is RaceAccess & { account: Account } =>
  !!access?.account && (access.role === 'owner' || access.role === 'coordinator');
