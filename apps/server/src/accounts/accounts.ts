// People's accounts in the hosted version: signing in by an emailed link or
// with Google, staying signed in on a browser, and each person's role at
// each race. Kept in the server's own tables (derby_data.accounts and the
// rest), never in a race's.
//
// - A sign-in link works once, for 15 minutes. Only a hash of its token is
//   stored; opening the link shows a button, and the button signs in (so a
//   mail scanner that opens links doesn't use them up).
// - A signed-in browser holds a token in the account cookie (the whole site);
//   only its hash is stored. It stays signed in until 30 days without a visit.
// - Roles: owner (the organizer), coordinator, crew. Owners invite people by
//   email (an invite works once, for 48 hours, for whoever opens it), change
//   and remove roles; a race always keeps at least one Owner.

import { createHash, randomBytes } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import type { Pool, PoolClient } from 'pg';
import { serverPool } from '../db/race-db.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import type { RaceStatus } from '../http/race-context.ts';

export const ACCOUNT_COOKIE = 'derbynext_account';
export const SIGN_IN_LINK_MS = 15 * 60_000;
export const ACCOUNT_IDLE_MS = 30 * 24 * 3600_000;
export const INVITE_MS = 48 * 3600_000;
/** How often a signed-in browser's last visit is written down (not on every request). */
const TOUCH_EVERY_MS = 3600_000;

export type RaceRole = 'owner' | 'coordinator' | 'crew';
export const RACE_ROLES: readonly RaceRole[] = ['owner', 'coordinator', 'crew'];
export const ROLE_NAME: Record<RaceRole, string> = { owner: 'Owner', coordinator: 'Coordinator', crew: 'Crew' };
export const isRaceRole = (role: unknown): role is RaceRole => RACE_ROLES.includes(role as RaceRole);

/** Someone with a role at a race. */
export interface RaceMember extends Account { role: RaceRole }
/** An invite not yet used. */
export interface PendingInvite { id: number; email: string; role: RaceRole; invitedBy: string; expires: Date }
/** What an invite link is for. */
export interface InviteDetails { raceId: number; slug: string; email: string; role: RaceRole; invitedBy: string }
/** Why a role couldn't change: it would leave the race with no Owner, or the person has no role there. */
export type RoleChange = 'ok' | 'last-owner' | 'missing';

/** Higher roles first: accepting an invite never lowers someone's role. */
const RANK_SQL = "array_position(ARRAY['crew', 'coordinator', 'owner'], %s)";

export interface Account { id: number; email: string; name: string }

/** Sends the emails accounts need (sign-in links; invites in step 3d). */
export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

/** Development: the email goes to the server's log, link and all. */
export class LogMailer implements Mailer {
  readonly sent: { to: string; subject: string; text: string }[] = [];
  readonly #log: (line: string) => void;
  constructor(log: (line: string) => void = (line) => console.log(line)) {
    this.#log = log;
  }
  async send(to: string, subject: string, text: string): Promise<void> {
    this.sent.push({ to, subject, text });
    this.#log(`EMAIL to ${to}: ${subject}\n${text}`);
  }
}

/** Production: sends transactional emails via Resend's HTTPS API (no extra npm dependency). */
export class ResendMailer implements Mailer {
  readonly #apiKey: string;
  readonly #from: string;
  constructor(apiKey: string, from: string) {
    this.#apiKey = apiKey;
    this.#from = from;
  }
  async send(to: string, subject: string, text: string): Promise<void> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.#apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.#from, to: [to], subject, text }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      throw new Error(`Email send failed (${res.status}): ${await res.text()}`);
    }
  }
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
}

/** Production: sends transactional emails via an SMTP server (e.g. IONOS, Fastmail, SES). */
export class SmtpMailer implements Mailer {
  readonly #transporter: Transporter;
  readonly #from: string;
  constructor(config: SmtpConfig) {
    this.#from = config.from;
    this.#transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      ...(config.user ? { auth: { user: config.user, pass: config.pass ?? '' } } : {}),
    });
  }
  async send(to: string, subject: string, text: string): Promise<void> {
    await this.#transporter.sendMail({ from: this.#from, to, subject, text });
  }
}

/** Picks SmtpMailer when DERBYNEXT_SMTP_HOST is set, ResendMailer when DERBYNEXT_RESEND_API_KEY is set, otherwise LogMailer. */
export function defaultMailer(): Mailer {
  const smtpHost = process.env.DERBYNEXT_SMTP_HOST?.trim();
  if (smtpHost) {
    const rawPort = process.env.DERBYNEXT_SMTP_PORT?.trim();
    const port = rawPort ? Number(rawPort) : 587;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid DERBYNEXT_SMTP_PORT: ${rawPort}`);
    }
    const rawSecure = process.env.DERBYNEXT_SMTP_SECURE?.trim().toLowerCase();
    const secure = rawSecure === '1' || rawSecure === 'true' ? true : rawSecure === '0' || rawSecure === 'false' ? false : port === 465;
    const user = process.env.DERBYNEXT_SMTP_USER?.trim() || undefined;
    const pass = process.env.DERBYNEXT_SMTP_PASS ?? undefined;
    const from = process.env.DERBYNEXT_EMAIL_FROM?.trim() || (user && isEmail(user) ? `DerbyNext <${user}>` : 'DerbyNext <noreply@derbynext.app>');
    return new SmtpMailer({ host: smtpHost, port, secure, user, pass, from });
  }
  const key = process.env.DERBYNEXT_RESEND_API_KEY?.trim();
  if (!key) return new LogMailer();
  const from = process.env.DERBYNEXT_EMAIL_FROM?.trim() || 'DerbyNext <noreply@derbynext.app>';
  return new ResendMailer(key, from);
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');

/** A plausible email address (the link that's sent is the real check). */
export function isEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(email);
}

/**
 * Where a sign-in may go afterwards: an address on this site, written from its
 * top ("/pack153/checkin"), never another site ("//evil.example", "https://…").
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\') || /[\s\u0000-\u001f]/.test(next)) return '/account';
  return next;
}

export class Accounts {
  readonly mailer: Mailer;
  readonly #pool: () => Promise<Pool>;

  constructor(mailer: Mailer, pool: () => Promise<Pool> = serverPool) {
    this.mailer = mailer;
    this.#pool = pool;
  }

  async #q<T = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<T[]> {
    return (await (await this.#pool()).query(sql, values)).rows as T[];
  }

  /** The account for this email, made if it's new. */
  async findOrCreate(email: string, name = ''): Promise<Account> {
    const rows = await this.#q<{ account_id: string; email: string; name: string }>(
      `INSERT INTO ${DATA_SCHEMA}.accounts (email, name) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET name = CASE WHEN accounts.name = '' THEN EXCLUDED.name ELSE accounts.name END
       RETURNING account_id, email, name`, [email.trim(), name.trim()]);
    return { id: Number(rows[0]!.account_id), email: rows[0]!.email, name: rows[0]!.name };
  }

  async byId(id: number): Promise<Account | null> {
    const row = (await this.#q<{ email: string; name: string }>(`SELECT email, name FROM ${DATA_SCHEMA}.accounts WHERE account_id = $1`, [id]))[0];
    return row ? { id, email: row.email, name: row.name } : null;
  }

  async byEmail(email: string): Promise<Account | null> {
    const row = (await this.#q<{ account_id: string; email: string; name: string }>(
      `SELECT account_id, email, name FROM ${DATA_SCHEMA}.accounts WHERE email = $1`, [email.trim()]))[0];
    return row ? { id: Number(row.account_id), email: row.email, name: row.name } : null;
  }

  /**
   * Emails a sign-in link (a new account is made only when it's used). The
   * same reply whether or not the address has an account, so the form can't
   * be used to find out who has one.
   */
  async sendSignInLink(email: string, origin: string, next: string): Promise<void> {
    const token = newToken();
    await this.#q(`INSERT INTO ${DATA_SCHEMA}.sign_in_links (token_hash, email, next, expires) VALUES ($1, $2, $3, $4)`,
      [hash(token), email.trim(), safeNext(next), new Date(Date.now() + SIGN_IN_LINK_MS)]);
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.sign_in_links WHERE expires < now() - interval '1 day'`);
    const link = `${origin}/account/signin?token=${token}`;
    await this.mailer.send(email.trim(), 'Sign in to DerbyNext',
      `Open this link to sign in to DerbyNext:\n\n${link}\n\nIt works once, for 15 minutes. If you didn't ask to sign in, ignore this email.`);
  }

  /** What an unused, unexpired sign-in link is for (without using it), or null. */
  async peekSignInLink(token: string): Promise<{ email: string; next: string } | null> {
    const row = (await this.#q<{ email: string; next: string }>(
      `SELECT email, next FROM ${DATA_SCHEMA}.sign_in_links WHERE token_hash = $1 AND used IS NULL AND expires > now()`, [hash(token)]))[0];
    return row ?? null;
  }

  /** Uses a sign-in link (once): the account it signs in to, and where to go next; null if it's used, expired or unknown. */
  async useSignInLink(token: string): Promise<{ account: Account; next: string } | null> {
    const row = (await this.#q<{ email: string; next: string }>(
      `UPDATE ${DATA_SCHEMA}.sign_in_links SET used = now() WHERE token_hash = $1 AND used IS NULL AND expires > now() RETURNING email, next`,
      [hash(token)]))[0];
    if (!row) return null;
    return { account: await this.findOrCreate(row.email), next: safeNext(row.next) };
  }

  /** Google said who this is (a verified email): their account, linked to their Google id. */
  async googleSignIn(sub: string, email: string, name: string): Promise<Account> {
    const linked = (await this.#q<{ account_id: string }>(`SELECT account_id FROM ${DATA_SCHEMA}.accounts WHERE google_sub = $1`, [sub]))[0];
    if (linked) return (await this.byId(Number(linked.account_id)))!;
    const account = await this.findOrCreate(email, name);
    await this.#q(`UPDATE ${DATA_SCHEMA}.accounts SET google_sub = $2 WHERE account_id = $1 AND google_sub IS NULL`, [account.id, sub]);
    return account;
  }

  /** Signs a browser in: the token for its account cookie. */
  async startSession(account: Account): Promise<string> {
    const token = newToken();
    await this.#q(`INSERT INTO ${DATA_SCHEMA}.account_sessions (token_hash, account_id) VALUES ($1, $2)`, [hash(token), account.id]);
    await this.#q(`UPDATE ${DATA_SCHEMA}.accounts SET last_sign_in = now() WHERE account_id = $1`, [account.id]);
    return token;
  }

  /** Who a browser's account cookie signs in, or null (unknown, signed out, or 30 days unused). */
  async sessionAccount(token: string | null | undefined): Promise<Account | null> {
    if (!token || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const row = (await this.#q<{ account_id: string; email: string; name: string; touched: Date }>(
      `SELECT s.account_id, a.email, a.name, s.touched FROM ${DATA_SCHEMA}.account_sessions s
       JOIN ${DATA_SCHEMA}.accounts a ON a.account_id = s.account_id WHERE s.token_hash = $1 AND s.touched > $2`,
      [hash(token), new Date(Date.now() - ACCOUNT_IDLE_MS)]))[0];
    if (!row) return null;
    if (Date.now() - row.touched.getTime() > TOUCH_EVERY_MS) {
      await this.#q(`UPDATE ${DATA_SCHEMA}.account_sessions SET touched = now() WHERE token_hash = $1`, [hash(token)]);
    }
    return { id: Number(row.account_id), email: row.email, name: row.name };
  }

  async endSession(token: string): Promise<void> {
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.account_sessions WHERE token_hash = $1`, [hash(token)]);
  }

  /** Signs the account out on every browser. */
  async endAllSessions(account: Account): Promise<void> {
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.account_sessions WHERE account_id = $1`, [account.id]);
  }

  async roleAt(account: Account, raceId: number): Promise<RaceRole | null> {
    const row = (await this.#q<{ role: RaceRole }>(`SELECT role FROM ${DATA_SCHEMA}.race_roles WHERE race_id = $1 AND account_id = $2`, [raceId, account.id]))[0];
    return row?.role ?? null;
  }

  async grantRole(raceId: number, account: Account, role: RaceRole): Promise<void> {
    await this.#q(`INSERT INTO ${DATA_SCHEMA}.race_roles (race_id, account_id, role) VALUES ($1, $2, $3)
      ON CONFLICT (race_id, account_id) DO UPDATE SET role = EXCLUDED.role`, [raceId, account.id, role]);
  }

  /** Runs with the race's row locked, so changes to its roles happen one at a time. */
  async #lockedRace<T>(raceId: number, work: (q: <R = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<R[]>) => Promise<T>): Promise<T> {
    const client: PoolClient = await (await this.#pool()).connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT 1 FROM ${DATA_SCHEMA}.races WHERE race_id = $1 FOR UPDATE`, [raceId]);
      const result = await work(async <R>(sql: string, values: unknown[] = []) => (await client.query(sql, values)).rows as R[]);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Everyone with a role at the race: Owners first, then by name or email. */
  async members(raceId: number): Promise<RaceMember[]> {
    const rows = await this.#q<{ account_id: string; email: string; name: string; role: RaceRole }>(
      `SELECT a.account_id, a.email, a.name, rr.role FROM ${DATA_SCHEMA}.race_roles rr JOIN ${DATA_SCHEMA}.accounts a ON a.account_id = rr.account_id
       WHERE rr.race_id = $1 ORDER BY ${RANK_SQL.replace('%s', 'rr.role')} DESC, lower(COALESCE(NULLIF(a.name, ''), a.email::text)), a.account_id`, [raceId]);
    return rows.map((r) => ({ id: Number(r.account_id), email: r.email, name: r.name, role: r.role }));
  }

  /** Changes someone's role at the race (not the last Owner's to something else). */
  async setRole(raceId: number, accountId: number, role: RaceRole): Promise<RoleChange> {
    return await this.#lockedRace(raceId, async (q) => {
      const current = (await q<{ role: RaceRole }>(`SELECT role FROM ${DATA_SCHEMA}.race_roles WHERE race_id = $1 AND account_id = $2`, [raceId, accountId]))[0];
      if (!current) return 'missing';
      if (current.role === 'owner' && role !== 'owner' && await this.#owners(q, raceId) <= 1) return 'last-owner';
      await q(`UPDATE ${DATA_SCHEMA}.race_roles SET role = $3 WHERE race_id = $1 AND account_id = $2`, [raceId, accountId, role]);
      return 'ok';
    });
  }

  /** Takes away someone's role at the race (not the last Owner's). */
  async removeRole(raceId: number, accountId: number): Promise<RoleChange> {
    return await this.#lockedRace(raceId, async (q) => {
      const current = (await q<{ role: RaceRole }>(`SELECT role FROM ${DATA_SCHEMA}.race_roles WHERE race_id = $1 AND account_id = $2`, [raceId, accountId]))[0];
      if (!current) return 'missing';
      if (current.role === 'owner' && await this.#owners(q, raceId) <= 1) return 'last-owner';
      await q(`DELETE FROM ${DATA_SCHEMA}.race_roles WHERE race_id = $1 AND account_id = $2`, [raceId, accountId]);
      return 'ok';
    });
  }

  async #owners(q: <R = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<R[]>, raceId: number): Promise<number> {
    return Number((await q<{ n: string }>(`SELECT count(*) AS n FROM ${DATA_SCHEMA}.race_roles WHERE race_id = $1 AND role = 'owner'`, [raceId]))[0]!.n);
  }

  /**
   * Emails an invite to a role at the race (replacing one already waiting for
   * that address there). The link works once, for 48 hours.
   */
  async invite(raceId: number, slug: string, email: string, role: RaceRole, by: Account, origin: string): Promise<void> {
    const token = newToken();
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.invites WHERE race_id = $1 AND email = $2 AND used IS NULL`, [raceId, email.trim()]);
    await this.#q(`INSERT INTO ${DATA_SCHEMA}.invites (token_hash, race_id, email, role, invited_by, expires) VALUES ($1, $2, $3, $4, $5, $6)`,
      [hash(token), raceId, email.trim(), role, by.id, new Date(Date.now() + INVITE_MS)]);
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.invites WHERE expires < now() - interval '30 days'`);
    const who = by.name || by.email;
    await this.mailer.send(email.trim(), `${who} invited you to help run a race`,
      `${who} invited you to be ${ROLE_NAME[role]} at the race ${origin}/${slug}/ on DerbyNext.\n\n`
      + `Open this link to accept:\n\n${origin}/account/invite?token=${token}\n\nIt works once, for 48 hours.`);
  }

  /** Invites waiting at the race, newest first. */
  async pendingInvites(raceId: number): Promise<PendingInvite[]> {
    const rows = await this.#q<{ invite_id: string; email: string; role: RaceRole; by: string | null; expires: Date }>(
      `SELECT i.invite_id, i.email, i.role, COALESCE(NULLIF(a.name, ''), a.email::text) AS by, i.expires FROM ${DATA_SCHEMA}.invites i
       LEFT JOIN ${DATA_SCHEMA}.accounts a ON a.account_id = i.invited_by
       WHERE i.race_id = $1 AND i.used IS NULL AND i.expires > now() ORDER BY i.created DESC, i.invite_id DESC`, [raceId]);
    return rows.map((r) => ({ id: Number(r.invite_id), email: r.email, role: r.role, invitedBy: r.by ?? '', expires: r.expires }));
  }

  async revokeInvite(raceId: number, inviteId: number): Promise<void> {
    await this.#q(`DELETE FROM ${DATA_SCHEMA}.invites WHERE race_id = $1 AND invite_id = $2 AND used IS NULL`, [raceId, inviteId]);
  }

  /** What an unused, unexpired invite link is for (without using it), or null. */
  async peekInvite(token: string): Promise<InviteDetails | null> {
    const row = (await this.#q<{ race_id: string; slug: string; email: string; role: RaceRole; by: string | null }>(
      `SELECT i.race_id, r.slug, i.email, i.role, COALESCE(NULLIF(a.name, ''), a.email::text) AS by FROM ${DATA_SCHEMA}.invites i
       JOIN ${DATA_SCHEMA}.races r ON r.race_id = i.race_id LEFT JOIN ${DATA_SCHEMA}.accounts a ON a.account_id = i.invited_by
       WHERE i.token_hash = $1 AND i.used IS NULL AND i.expires > now() AND r.slug IS NOT NULL`, [hash(token)]))[0];
    return row ? { raceId: Number(row.race_id), slug: row.slug, email: row.email, role: row.role, invitedBy: row.by ?? '' } : null;
  }

  /**
   * Uses an invite (once) for this account, whichever email it has: the role
   * at the race, unless the account has a higher one there already. The race's
   * address, or null if the invite is used, expired or unknown.
   */
  async acceptInvite(token: string, account: Account): Promise<{ slug: string; role: RaceRole } | null> {
    const row = (await this.#q<{ race_id: string; role: RaceRole }>(
      `UPDATE ${DATA_SCHEMA}.invites SET used = now(), used_by = $2 WHERE token_hash = $1 AND used IS NULL AND expires > now() RETURNING race_id, role`,
      [hash(token), account.id]))[0];
    if (!row) return null;
    const rows = await this.#q<{ role: RaceRole; slug: string }>(
      `WITH granted AS (INSERT INTO ${DATA_SCHEMA}.race_roles (race_id, account_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (race_id, account_id) DO UPDATE SET role = CASE
           WHEN ${RANK_SQL.replace('%s', 'EXCLUDED.role')} > ${RANK_SQL.replace('%s', 'race_roles.role')} THEN EXCLUDED.role ELSE race_roles.role END
         RETURNING role)
       SELECT g.role, r.slug FROM granted g, ${DATA_SCHEMA}.races r WHERE r.race_id = $1`, [Number(row.race_id), account.id, row.role]);
    return { slug: rows[0]!.slug, role: rows[0]!.role };
  }

  /** The races the account has a role at, by address, and whether each is approved. */
  async racesOf(account: Account): Promise<{ slug: string; role: RaceRole; status: RaceStatus }[]> {
    return await this.#q<{ slug: string; role: RaceRole; status: RaceStatus }>(
      `SELECT r.slug, rr.role, r.status FROM ${DATA_SCHEMA}.race_roles rr JOIN ${DATA_SCHEMA}.races r ON r.race_id = rr.race_id
       WHERE rr.account_id = $1 AND r.slug IS NOT NULL ORDER BY r.slug`, [account.id]);
  }

  /** Whether this email already belongs to an account with a role at another race. */
  async hasOtherRaces(email: string, excludeRaceId: number): Promise<boolean> {
    const rows = await this.#q(
      `SELECT 1 FROM ${DATA_SCHEMA}.accounts a JOIN ${DATA_SCHEMA}.race_roles rr ON rr.account_id = a.account_id
       WHERE a.email = $1 AND rr.race_id <> $2 LIMIT 1`,
      [email.trim(), excludeRaceId],
    );
    return rows.length > 0;
  }
}
