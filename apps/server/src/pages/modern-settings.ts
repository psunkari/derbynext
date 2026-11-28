// /api/settings-all: everything the Settings page's race settings show.

import { isAbsolute, resolve } from 'node:path';
import type { AppContext } from '../app-context.ts';
import { folderTrouble } from '../domain/photo-library.ts';
import { Photos } from '../domain/photos.ts';
import { settingsLocked } from '../domain/setup-details.ts';
import { currentRace } from '../http/race-context.ts';
import { websiteFiles } from '../http/static-files.ts';
import type { Router } from '../http/router.ts';
import { Permission } from '../session/permissions.ts';
import { registerPageApi } from './modern-page.ts';

/** The image sets (Images/<set>) the website has, Generic first. */
export function imageSets(): string[] | null {
  const names = websiteFiles().list('Images');
  if (!names) return null;
  return names.filter((n) => !n.startsWith('.')).map((n) => n.replace(/\/$/, ''))
    .sort((a, b) => (a === 'Generic' ? -1 : b === 'Generic' ? 1 : a < b ? -1 : a > b ? 1 : 0));
}

export function registerSettingsApi(router: Router, app: AppContext): void {
  registerPageApi(router, app, '/api/settings-all', Permission.SetUp, async ({ db, settings, session }) => {
    // Settles the Now Racing photos setting
    const photos = await Photos.load(db, session.cwd);
    await photos.photosOnNowRacing();
    const values: Record<string, string> = {};
    for (const r of await db.all<{ itemkey: string; itemvalue: string | null }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid')) {
      values[r.itemkey] = r.itemvalue ?? '';
    }
    const folder = (key: string, fallback?: string) => {
      const path = values[key] ?? (fallback ? values[fallback] : undefined) ?? '';
      const full = path === '' ? '' : isAbsolute(path) ? path : resolve(session.cwd, path);
      return { path, trouble: path === '' ? null : folderTrouble(photos.files, full, path) };
    };
    const labels = settings.labels();
    return {
      values,
      imageSets: imageSets(),
      locked: settingsLocked(session.configdir),
      hosted: Boolean(currentRace()),
      schedulesExist: (await db.value<number>("SELECT COUNT(*) FROM RaceChart WHERE COALESCE(completed, '') = ''") ?? 0) > 0,
      labels: { partition: labels.partition.singular, supergroup: labels.supergroup.singular, group: labels.group.singular },
      folders: {
        'photo-dir': folder('photo-directory'),
        'car-photo-dir': folder('car-photo-directory', 'photo-directory'),
        'video-dir': folder('video-directory'),
      },
    };
  });
}
