// Hosted 30-day data retention: warns race Owners 7 days before deletion,
// and deletes personal data (photos, videos, family sign-ups/codes, sessions)
// 30 days after the race date (or 60 days if extended once by an Owner).
// Race results (racer names, car numbers, times, standings, awards) and
// volunteer accounts stay.

import type { Pool } from 'pg';
import { forgetRace, hostedRaceKey, raceDb, serverPool } from '../db/race-db.ts';
import { DATA_SCHEMA } from '../db/shared-schema.ts';
import type { ObjectStore } from '../media/object-store.ts';
import type { Mailer } from './accounts.ts';

export const RETENTION_DAYS = 30;
export const EXTENSION_DAYS = 30;
export const WARNING_DAYS_BEFORE = 7;

/** Adds `days` calendar days to a YYYY-MM-DD string, returning YYYY-MM-DD. */
export function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return dt.toISOString().slice(0, 10);
}

export interface RetentionSchedule {
  raceDate: string;
  cleanupDate: string;
  warningDate: string;
  daysTotal: number;
}

export function retentionSchedule(raceDate: string, extended: boolean): RetentionSchedule {
  const daysTotal = RETENTION_DAYS + (extended ? EXTENSION_DAYS : 0);
  const cleanupDate = addDays(raceDate, daysTotal);
  const warningDate = addDays(cleanupDate, -WARNING_DAYS_BEFORE);
  return { raceDate, cleanupDate, warningDate, daysTotal };
}

function dateYmd(d: Date | string): string {
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

export interface RetentionResult {
  warned: string[];
  cleaned: string[];
  errors: string[];
}

/** Immediately deletes a hosted race's personal media, family sign-ups/codes, and browser sessions while keeping race results and accounts. */
export async function cleanupRacePersonalData(raceId: number, slug: string, store: ObjectStore, poolArg?: Pool): Promise<void> {
  const pool = poolArg ?? await serverPool();
  await store.deletePrefix(`races/${raceId}/`);
  await pool.query(`DELETE FROM ${DATA_SCHEMA}.media WHERE race_id = $1`, [raceId]);
  await pool.query(`DELETE FROM ${DATA_SCHEMA}.sessions WHERE key LIKE $1`, [`${slug}:%`]);

  const db = await raceDb(hostedRaceKey(slug));
  if (await db.tableExists('RegistrationInfo')) {
    await db.run("UPDATE RegistrationInfo SET imagefile = '', carphoto = ''");
  }
  if (await db.tableExists('DerbyNextFamilyRacers')) {
    await db.run('DELETE FROM DerbyNextFamilyRacers');
  }

  await pool.query(`UPDATE ${DATA_SCHEMA}.races SET retention_cleaned_at = now() WHERE race_id = $1`, [raceId]);
  forgetRace(slug);
}

/**
 * Runs one pass of the hosted retention job:
 * 1. Races at or past their cleanup date have their media, family sign-up links,
 *    and browser sessions deleted; results, standings, awards, and accounts stay.
 * 2. Races within 7 days of their cleanup date (and not yet warned) email their
 *    Owners with a reminder to download the race or use their one-time extension.
 */
export async function runRetentionJob(options: {
  store: ObjectStore;
  mailer: Mailer;
  origin: string;
  today?: string;
  pool?: Pool;
}): Promise<RetentionResult> {
  const pool = options.pool ?? await serverPool();
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const origin = options.origin.replace(/\/$/, '');
  const warned: string[] = [];
  const cleaned: string[] = [];
  const errors: string[] = [];

  const rows = (await pool.query(
    `SELECT race_id, slug, name, race_date, retention_extended_at, retention_warned_at
     FROM ${DATA_SCHEMA}.races
     WHERE race_date IS NOT NULL AND retention_cleaned_at IS NULL
     ORDER BY race_date, race_id`,
  )).rows as {
    race_id: number;
    slug: string;
    name: string;
    race_date: Date | string;
    retention_extended_at: Date | null;
    retention_warned_at: Date | null;
  }[];

  for (const row of rows) {
    try {
      const raceId = Number(row.race_id);
      const raceDate = dateYmd(row.race_date);
      const extended = row.retention_extended_at !== null;
      const { cleanupDate, warningDate } = retentionSchedule(raceDate, extended);

      if (today >= cleanupDate) {
        await cleanupRacePersonalData(raceId, row.slug, options.store, pool);
        cleaned.push(row.slug);
      } else if (today >= warningDate && row.retention_warned_at === null) {
        const owners = (await pool.query(
          `SELECT a.email FROM ${DATA_SCHEMA}.race_roles r
           JOIN ${DATA_SCHEMA}.accounts a USING (account_id)
           WHERE r.race_id = $1 AND r.role = 'owner'
           ORDER BY a.email`,
          [raceId],
        )).rows as { email: string }[];

        const raceName = row.name || row.slug;
        const backupsUrl = `${origin}/${row.slug}/setup`;
        const subject = `DerbyNext: ${raceName} personal data will be deleted on ${cleanupDate}`;
        const text = [
          `Hello,`,
          ``,
          `This is a reminder that personal data (racer and car photos, replay videos, family sign-ups, and codes) for "${raceName}" is scheduled to be deleted on ${cleanupDate}.`,
          `Race results, standings, and awards will remain available.`,
          ``,
          `Before ${cleanupDate}, you can:`,
          `- Download a full backup of the race (.zip with database and photos) from Backups: ${backupsUrl}`,
          ...(!extended ? [`- Extend the retention date once by 30 days on the Backups page: ${backupsUrl}`] : []),
          ``,
          `— DerbyNext`,
        ].join('\n');

        let sentAny = owners.length === 0;
        for (const owner of owners) {
          try {
            await options.mailer.send(owner.email, subject, text);
            sentAny = true;
          } catch (mailErr) {
            errors.push(`${row.slug} (${owner.email}): ${(mailErr as Error).message}`);
          }
        }
        if (sentAny) {
          await pool.query(`UPDATE ${DATA_SCHEMA}.races SET retention_warned_at = now() WHERE race_id = $1`, [raceId]);
          warned.push(row.slug);
        }
      }
    } catch (err) {
      errors.push(`${row.slug}: ${(err as Error).message}`);
    }
  }

  return { warned, cleaned, errors };
}
