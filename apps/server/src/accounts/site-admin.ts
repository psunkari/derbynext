// The site admin's work on hosted races (the /admin pages, step 4): who is a
// site admin, the races and their requests, approving, declining, closing
// and reopening, caps, changing a race's address, deleting a race, and
// helping at a race as its Owner. Every change is written to the admin log,
// which a race's Owners can read on its People page.
//
// Site admins: signed-in accounts whose email is in DERBYNEXT_ADMIN_EMAILS
// (comma-separated). When deployed, Cloud IAP also stands in front of /admin.

import { existsSync, renameSync, rmSync } from 'node:fs';
import type { Pool } from 'pg';
import { dirname } from 'node:path';
import { forgetRace, hostedRaceKey, serverPool } from '../db/race-db.ts';
import { mediaStore } from '../media/object-store.ts';
import { mediaUsage } from '../media/race-files.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import { RESERVED_SLUGS, type RaceStatus, SLUG_PATTERN } from '../http/race-context.ts';
import type { Account, Accounts } from './accounts.ts';
import { RaceRequests } from './race-requests.ts';

/** How long "Open as Owner" lasts. */
export const HELP_MS = 8 * 3600_000;

export function siteAdminEmails(): string[] {
  return (process.env.DERBYNEXT_ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}

export function isSiteAdmin(account: Account | null | undefined): boolean {
  return !!account && siteAdminEmails().includes(account.email.toLowerCase());
}

export interface AdminRace {
  id: number;
  slug: string;
  status: RaceStatus;
  name: string;
  club: string;
  date: string;
  timeZone: string;
  expectedRacers: number | null;
  note: string;
  requestedBy: string;
  created: Date;
  decided: Date | null;
  decisionNote: string;
  maxRacers: number;
  maxMediaMb: number;
  racers: number;
  /** Bytes of photos and videos kept. */
  mediaBytes: number;
  owners: string[];
}

export interface AdminLogEntry { slug: string; admin: string; action: string; detail: string; at: Date }

export type AdminRefusal = 'missing' | 'slug' | 'slug-taken' | 'caps' | 'confirm' | 'status';

export const ADMIN_REFUSALS: Record<AdminRefusal, string> = {
  missing: 'There is no such race.',
  slug: 'An address takes 3 to 40 lower-case letters, digits and dashes (not at the start or end), and isn\'t one the site uses.',
  'slug-taken': 'That address is taken.',
  caps: 'Racers: 1 to 5000. Media: 1 MB to 1,000,000 MB.',
  confirm: 'Type the race\'s address to confirm.',
  status: 'The race isn\'t in a state where that can be done.',
};

const dateText = (d: Date | null) => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';

export class SiteAdmin {
  readonly #accounts: Accounts;
  readonly #pool: () => Promise<Pool>;
  /** A race's folder on disk, by address (photos, videos, logs until step 5). */
  readonly #folder: (slug: string) => Promise<string | null>;

  constructor(accounts: Accounts, folder: (slug: string) => Promise<string | null>, pool: () => Promise<Pool> = serverPool) {
    this.#accounts = accounts;
    this.#folder = folder;
    this.#pool = pool;
  }

  async #q<T = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<T[]> {
    return (await (await this.#pool()).query(sql, values)).rows as T[];
  }

  async log(admin: Account, raceId: number | null, slug: string, action: string, detail = ''): Promise<void> {
    await this.#q(`INSERT INTO ${DATA_SCHEMA}.admin_log (race_id, slug, admin_email, action, detail) VALUES ($1, $2, $3, $4, $5)`,
      [raceId, slug, admin.email, action, detail]);
  }

  /** The admin log, newest first: one race's (by id), or everything. */
  async logEntries(raceId?: number, limit = 200): Promise<AdminLogEntry[]> {
    const rows = await this.#q<{ slug: string; admin_email: string; action: string; detail: string; at: Date }>(
      `SELECT slug, admin_email, action, detail, at FROM ${DATA_SCHEMA}.admin_log WHERE ($1::bigint IS NULL OR race_id = $1)
       ORDER BY at DESC, log_id DESC LIMIT $2`, [raceId ?? null, limit]);
    return rows.map((r) => ({ slug: r.slug, admin: r.admin_email, action: r.action, detail: r.detail, at: r.at }));
  }

  /** Races, pending ones first, then newest; with their racer counts and Owners. */
  async races(status?: RaceStatus): Promise<AdminRace[]> {
    const rows = await this.#q<{ race_id: string; slug: string; status: RaceStatus; name: string; club: string; race_date: Date | null;
      time_zone: string; expected_racers: number | null; note: string; by: string | null; created: Date; decided: Date | null;
      decision_note: string; max_racers: number; max_media_mb: number; racers: string; owners: string[] | null }>(
      `SELECT r.race_id, r.slug, r.status, r.name, r.club, r.race_date, r.time_zone, r.expected_racers, r.note, a.email AS by,
         r.created, r.decided, r.decision_note, r.max_racers, r.max_media_mb,
         (SELECT COUNT(*) FROM ${DATA_SCHEMA}.registrationinfo ri WHERE ri.race_id = r.race_id) AS racers,
         (SELECT array_agg(o.email::text ORDER BY o.email) FROM ${DATA_SCHEMA}.race_roles rr JOIN ${DATA_SCHEMA}.accounts o ON o.account_id = rr.account_id
           WHERE rr.race_id = r.race_id AND rr.role = 'owner') AS owners
       FROM ${DATA_SCHEMA}.races r LEFT JOIN ${DATA_SCHEMA}.accounts a ON a.account_id = r.requested_by
       WHERE r.slug IS NOT NULL AND ($1::text IS NULL OR r.status = $1)
       ORDER BY (r.status = 'pending') DESC, r.created DESC, r.race_id DESC`, [status ?? null]);
    const media = await mediaUsage();
    return rows.map((r) => ({
      id: Number(r.race_id), slug: r.slug, status: r.status, name: r.name, club: r.club, date: dateText(r.race_date), timeZone: r.time_zone,
      expectedRacers: r.expected_racers, note: r.note, requestedBy: r.by ?? '', created: r.created, decided: r.decided,
      decisionNote: r.decision_note, maxRacers: Number(r.max_racers), maxMediaMb: Number(r.max_media_mb), racers: Number(r.racers),
      owners: r.owners ?? [], mediaBytes: media.get(Number(r.race_id)) ?? 0,
    }));
  }

  async race(slug: string): Promise<AdminRace | null> {
    return (await this.races()).find((r) => r.slug === slug) ?? null;
  }

  /** Approves or declines a pending race (Owners are emailed). */
  async decide(admin: Account, slug: string, status: 'approved' | 'declined', note: string, origin: string): Promise<AdminRefusal | null> {
    const race = await this.race(slug);
    if (!race) return 'missing';
    if (race.status !== 'pending' && !(race.status === 'declined' && status === 'approved')) return 'status';
    await new RaceRequests(this.#accounts).decide(slug, status, note, origin);
    await this.log(admin, race.id, slug, status === 'approved' ? 'approved' : 'declined', note);
    return null;
  }

  /** Closes an approved race (team-only again), or reopens a closed one. */
  async setOpen(admin: Account, slug: string, open: boolean, note: string): Promise<AdminRefusal | null> {
    const race = await this.race(slug);
    if (!race) return 'missing';
    if (open ? race.status !== 'closed' : race.status !== 'approved') return 'status';
    await this.#q(`UPDATE ${DATA_SCHEMA}.races SET status = $2, decided = now(), decision_note = $3 WHERE race_id = $1`,
      [race.id, open ? 'approved' : 'closed', note]);
    forgetRace(slug);
    await this.log(admin, race.id, slug, open ? 'reopened' : 'closed', note);
    return null;
  }

  async setCaps(admin: Account, slug: string, maxRacers: number, maxMediaMb: number): Promise<AdminRefusal | null> {
    if (!Number.isInteger(maxRacers) || maxRacers < 1 || maxRacers > 5000
      || !Number.isInteger(maxMediaMb) || maxMediaMb < 1 || maxMediaMb > 1_000_000) return 'caps';
    const race = await this.race(slug);
    if (!race) return 'missing';
    await this.#q(`UPDATE ${DATA_SCHEMA}.races SET max_racers = $2, max_media_mb = $3 WHERE race_id = $1`, [race.id, maxRacers, maxMediaMb]);
    forgetRace(slug);
    await this.log(admin, race.id, slug, 'caps', `racers ${race.maxRacers} → ${maxRacers}; media ${race.maxMediaMb} MB → ${maxMediaMb} MB`);
    return null;
  }

  /**
   * Moves a race to a new address. Its folder moves too (and the race's
   * settings that name it); browsers' sessions and paired devices there are
   * left behind (their cookies are for the old address), so devices pair again.
   */
  async rename(admin: Account, slug: string, to: string): Promise<AdminRefusal | null> {
    if (!SLUG_PATTERN.test(to) || RESERVED_SLUGS.has(to)) return 'slug';
    const race = await this.race(slug);
    if (!race) return 'missing';
    if ((await this.#q(`SELECT 1 FROM ${DATA_SCHEMA}.races WHERE slug = $1`, [to])).length) return 'slug-taken';
    const from = await this.#folder(slug);
    const dest = await this.#folder(to);
    await this.#q(`UPDATE ${DATA_SCHEMA}.races SET slug = $2, path_key = $3 WHERE race_id = $1`, [race.id, to, hostedRaceKey(to)]);
    if (from && dest && existsSync(from) && !existsSync(dest)) {
      renameSync(from, dest);
      // Settings that name the folder (photo and video folders) follow it
      await this.#q(`UPDATE ${DATA_SCHEMA}.raceinfo SET itemvalue = $3 || substr(itemvalue, length($2) + 1)
        WHERE race_id = $1 AND (itemvalue = $2 OR itemvalue LIKE $4)`, [race.id, from, dest, `${from.replace(/[\\%_]/g, '\\$&')}/%`]);
    }
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.sessions WHERE key LIKE $1`, [`${slug}:%`]);
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.devices WHERE race_id = $1`, [race.id]);
    forgetRace(slug);
    forgetRace(to);
    await this.log(admin, race.id, to, 'address', `/${slug}/ → /${to}/`);
    return null;
  }

  /** Deletes a race and everything in it, for good: confirm is its address, typed. */
  async remove(admin: Account, slug: string, confirm: string): Promise<AdminRefusal | null> {
    const race = await this.race(slug);
    if (!race) return 'missing';
    if (confirm.trim() !== slug) return 'confirm';
    await this.log(admin, race.id, slug, 'deleted', `${race.name || slug}: ${race.racers} racers`);
    // Every race table and the server's own (roles, invites, devices, grants) go with the race row
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.races WHERE race_id = $1`, [race.id]);
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.sessions WHERE key LIKE $1`, [`${slug}:%`]);
    forgetRace(slug);
    const folder = await this.#folder(slug);
    // Its photos and videos in the media store (the media index went with the race row)
    if (folder) await mediaStore(dirname(dirname(folder))).deletePrefix(`races/${race.id}/`);
    if (folder && existsSync(folder)) rmSync(folder, { recursive: true, force: true });
    return null;
  }

  /** Lets the site admin act as an Owner at the race for a while (logged). */
  async help(admin: Account, slug: string): Promise<AdminRefusal | null> {
    const race = await this.race(slug);
    if (!race) return 'missing';
    await this.#q(`INSERT INTO ${DATA_SCHEMA}.admin_grants (race_id, account_id, expires) VALUES ($1, $2, $3)
      ON CONFLICT (race_id, account_id) DO UPDATE SET granted = now(), expires = EXCLUDED.expires`,
    [race.id, admin.id, new Date(Date.now() + HELP_MS)]);
    await this.log(admin, race.id, slug, 'helping', 'opened the race as its Owner');
    return null;
  }

  async endHelp(admin: Account, raceId: number, slug: string): Promise<void> {
    const ended = await this.#q(`DELETE FROM ${DATA_SCHEMA}.admin_grants WHERE race_id = $1 AND account_id = $2 RETURNING 1`, [raceId, admin.id]);
    if (ended.length) await this.log(admin, raceId, slug, 'done helping');
  }
}

/** Whether this account is helping at the race as a site admin now (and still a site admin). */
export async function helpingAt(account: Account, raceId: number, pool: () => Promise<Pool> = serverPool): Promise<boolean> {
  if (!isSiteAdmin(account)) return false;
  return (await (await pool()).query(`SELECT 1 FROM ${DATA_SCHEMA}.admin_grants WHERE race_id = $1 AND account_id = $2 AND expires > now()`,
    [raceId, account.id])).rows.length > 0;
}

