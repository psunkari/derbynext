// Asking for a new hosted race, and the site admin's answer.
//
// Anyone signed in may request a race (its address, name, club, date,
// expected racers and a note to the site admin); one request waits at a time
// per account. The race is made at once, pending, with the requester as its
// Owner: the team can plan it (invites and paired devices work), but nobody
// else sees it (no family sign-up, family pages or public pages) until the
// site admin approves it. Site admins hear of each request by email
// (DERBYNEXT_ADMIN_EMAILS) and answer on /admin or scripts/races.ts; the
// Owners hear the answer by email.

import type { Pool } from 'pg';
import { createHostedRace, forgetSlug, serverPool } from '../db/race-db.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import { RESERVED_SLUGS, type RaceStatus, SLUG_PATTERN, validTimeZone } from '../http/race-context.ts';
import type { Account, Accounts } from './accounts.ts';
import { siteAdminEmails } from './site-admin.ts';

export interface RaceRequest {
  slug: string;
  name: string;
  club: string;
  /** YYYY-MM-DD */
  date: string;
  expectedRacers: number | null;
  note: string;
  /** IANA name, e.g. America/Chicago */
  timeZone: string;
}

export interface RaceListing extends RaceRequest {
  id: number;
  status: RaceStatus;
  requestedBy: string;
  created: Date;
  decided: Date | null;
  decisionNote: string;
}

export type RequestRefusal = 'slug' | 'slug-taken' | 'name' | 'date' | 'racers' | 'time-zone' | 'pending';

export const REFUSALS: Record<RequestRefusal, string> = {
  slug: 'The address takes 3 to 40 lower-case letters, digits and dashes (not at the start or end).',
  'slug-taken': 'That address is taken: choose another.',
  name: 'Give the race a name.',
  date: 'Give the race\'s date (it must be today or later, within two years).',
  racers: 'Expected racers is a number from 1 to 1000.',
  'time-zone': 'Choose the time zone the race is in.',
  pending: 'You have a race waiting for approval: you can ask for another once it\'s been answered.',
};

/** What's wrong with a request, if anything (besides its address being taken). */
export function checkRequest(r: RaceRequest, today = new Date()): RequestRefusal | null {
  if (!SLUG_PATTERN.test(r.slug) || RESERVED_SLUGS.has(r.slug)) return 'slug';
  if (!r.name.trim() || r.name.length > 120) return 'name';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? new Date(`${r.date}T12:00:00Z`) : null;
  const day = 86_400_000;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== r.date
    || date.getTime() < today.getTime() - 2 * day || date.getTime() > today.getTime() + 731 * day) return 'date';
  if (!validTimeZone(r.timeZone)) return 'time-zone';
  if (r.expectedRacers !== null && (!Number.isInteger(r.expectedRacers) || r.expectedRacers < 1 || r.expectedRacers > 1000)) return 'racers';
  return null;
}

export class RaceRequests {
  readonly #accounts: Accounts;
  readonly #pool: () => Promise<Pool>;

  constructor(accounts: Accounts, pool: () => Promise<Pool> = serverPool) {
    this.#accounts = accounts;
    this.#pool = pool;
  }

  async #q<T = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<T[]> {
    return (await (await this.#pool()).query(sql, values)).rows as T[];
  }

  /** The account's request still waiting for an answer, if any. */
  async pendingOf(account: Account): Promise<string | null> {
    return (await this.#q<{ slug: string }>(`SELECT slug FROM ${DATA_SCHEMA}.races WHERE requested_by = $1 AND status = 'pending' LIMIT 1`,
      [account.id]))[0]?.slug ?? null;
  }

  /**
   * Makes the race, pending, with this account its Owner, and tells the site
   * admin. settings: the new race's own (its folders), as for a new local race.
   */
  async request(account: Account, r: RaceRequest, settings: [string, string][], origin: string): Promise<{ slug: string } | { refused: RequestRefusal }> {
    const wrong = checkRequest(r);
    if (wrong) return { refused: wrong };
    if (await this.pendingOf(account)) return { refused: 'pending' };
    if ((await this.#q(`SELECT 1 FROM ${DATA_SCHEMA}.races WHERE slug = $1`, [r.slug])).length) return { refused: 'slug-taken' };
    try {
      const db = await createHostedRace(r.slug, {
        settings: [...settings, ['derbynext-event', r.name.trim()], ['derbynext-public-phones', '1']],
        request: { name: r.name.trim(), club: r.club.trim(), date: r.date, expectedRacers: r.expectedRacers, note: r.note.trim(), by: account.id, timeZone: r.timeZone },
      });
      await this.#accounts.grantRole(db.raceId!, account, 'owner');
    } catch (err) {
      // Someone took the address at the same moment
      if ((err as { code?: string }).code === '23505') return { refused: 'slug-taken' };
      throw err;
    }
    const admins = siteAdminEmails();
    const text = `${account.name || account.email} (${account.email}) asked for a race:\n\n`
      + `  Address:  ${origin}/${r.slug}/\n  Name:     ${r.name}\n  Club:     ${r.club || '—'}\n  Date:     ${r.date}\n`
      + `  Racers:   ${r.expectedRacers ?? '—'}\n  Time zone: ${r.timeZone}\n  Note:     ${r.note || '—'}\n\n`
      + `Review at ${origin}/admin/race/${r.slug} or run: node scripts/races.ts approve ${r.slug}`;
    if (admins.length) {
      for (const admin of admins) {
        try {
          await this.#accounts.mailer.send(admin, `Race request: ${r.slug}`, text);
        } catch (err) {
          console.error(`Failed to email admin ${admin} for race request ${r.slug}:`, err);
        }
      }
    } else {
      console.log(`RACE REQUEST (no DERBYNEXT_ADMIN_EMAILS set)\n${text}`);
    }
    return { slug: r.slug };
  }

  /** Races, newest first; only those with this status if given. */
  async list(status?: RaceStatus): Promise<RaceListing[]> {
    const rows = await this.#q<{ race_id: string; slug: string; status: RaceStatus; name: string; club: string; race_date: Date | null;
      expected_racers: number | null; note: string; time_zone: string; by: string | null; created: Date; decided: Date | null; decision_note: string }>(
      `SELECT r.race_id, r.slug, r.status, r.name, r.club, r.race_date, r.expected_racers, r.note, r.time_zone, a.email AS by, r.created, r.decided, r.decision_note
       FROM ${DATA_SCHEMA}.races r LEFT JOIN ${DATA_SCHEMA}.accounts a ON a.account_id = r.requested_by
       WHERE r.slug IS NOT NULL AND ($1::text IS NULL OR r.status = $1) ORDER BY r.created DESC, r.race_id DESC`, [status ?? null]);
    return rows.map((r) => ({
      id: Number(r.race_id), slug: r.slug, status: r.status, name: r.name, club: r.club,
      date: r.race_date ? dateText(r.race_date) : '', expectedRacers: r.expected_racers, note: r.note, timeZone: r.time_zone,
      requestedBy: r.by ?? '', created: r.created, decided: r.decided, decisionNote: r.decision_note,
    }));
  }

  /** The site admin's answer: the race's Owners hear it by email. False if there's no such race. */
  async decide(slug: string, status: 'approved' | 'declined', note: string, origin: string): Promise<boolean> {
    const row = (await this.#q<{ race_id: string; name: string }>(
      `UPDATE ${DATA_SCHEMA}.races SET status = $2, decided = now(), decision_note = $3 WHERE slug = $1 RETURNING race_id, name`,
      [slug, status, note.trim()]))[0];
    if (!row) return false;
    forgetSlug(slug);
    const owners = (await this.#accounts.members(Number(row.race_id))).filter((m) => m.role === 'owner');
    const what = row.name || slug;
    for (const owner of owners) {
      try {
        await this.#accounts.mailer.send(owner.email, status === 'approved' ? `${what} is approved` : `${what} wasn't approved`,
          status === 'approved'
            ? `Your race ${what} at ${origin}/${slug}/ is approved: family sign-up and the race's public pages are open now.${note ? `\n\n${note}` : ''}`
            : `Your race ${what} at ${origin}/${slug}/ wasn't approved.${note ? `\n\n${note}` : ''}\n\nOnly you and your team can see it.`);
      } catch (err) {
        console.error(`Failed to email owner ${owner.email} for decision on ${slug}:`, err);
      }
    }
    return true;
  }
}

function dateText(d: Date): string {
  // pg reads DATE as local midnight
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
