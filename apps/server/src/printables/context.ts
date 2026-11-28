// Where printables find what they draw: the pictures that come with them,
// the race's emblem and other imagery, and racers' photos.

import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { hosted } from '../db/race-db.ts';
import { Settings } from '../db/settings.ts';
import { TypedDb } from '../db/typed-db.ts';
import { familyCode } from '../domain/families.ts';
import { Photos } from '../domain/photos.ts';
import type { PrintContext } from './document.ts';
import { currentRace } from '../http/race-context.ts';
import { websiteFiles } from '../http/static-files.ts';
import { imageInfo, loadImage } from './images.ts';
import type { ImageSource } from './surface.ts';

export interface PrintSite {
  db: TypedDb;
  /** The website folder, which relative photo paths are resolved against. */
  cwd: string;
  /** This race's own folder, if it has one. */
  homedir: string | false | null;
  /** The configuration folder as configured; its imagery folder is shared by races. */
  configDirAsGiven: string;
  timezone: string;
  /** A file that comes with DerbyNext, by its path in the website folder. */
  readAsset(path: string): Buffer | undefined;
  /** The configuration folder, where a config-url file fixes the server's address. */
  configDir?: string;
}

/** The fixed public address (DERBYNEXT_PUBLIC_URL, + /<slug> when hosted, or legacy config-url), or null. */
function fixedUrl(configDir: string | undefined): string | null {
  const base = process.env.DERBYNEXT_PUBLIC_URL?.trim().replace(/\/+$/, '');
  if (base && /^https?:\/\/\S+$/.test(base)) {
    const race = hosted() ? currentRace() : undefined;
    return race ? `${base}/${race.slug}` : base;
  }
  if (hosted() || !configDir) return null;
  try {
    const url = readFileSync(join(configDir, 'config-url'), 'utf8').trim().replace(/\/+$/, '');
    return /^https?:\/\/\S+$/.test(url) ? url : null;
  } catch {
    return null;
  }
}

/** The first file in dir named stem.<anything>, in the order PHP's glob() returns them. */
function firstWithStem(dir: string, stem: string): string | undefined {
  try {
    return readdirSync(dir).filter((f) => f.startsWith(stem + '.')).sort()[0];
  } catch {
    return undefined;
  }
}

export async function printContext(site: PrintSite): Promise<PrintContext> {
  const settings = await Settings.load(site.db);
  const absolute = (p: string): string => (isAbsolute(p) ? p : resolve(site.cwd, p));
  const assetImage = (path: string): ImageSource | undefined => {
    const data = site.readAsset(path);
    const info = data && imageInfo(data);
    return info ? { key: path, data: data!, ...info } : undefined;
  };
  const found = new Map<string, ImageSource | undefined>();
  const photos = await Photos.load(site.db, site.cwd);
  /** Hosted: the photos of the racer being drawn now, loaded from the media store. */
  let loaded = new Map<string, ImageSource>();
  const racePhoto = (p: string): string => {
    const file = absolute(p);
    return photos.head().recognizedPath(file) || photos.car().recognizedPath(file) ? file : '';
  };
  return {
    db: site.db,
    settings,
    timezone: site.timezone,
    docImage(path) {
      const image = assetImage(`print/docs/${path}`);
      if (!image) throw new Error(`Can't open image file: ${path}`);
      return image;
    },
    imageFile(stem) {
      if (found.has(stem)) return found.get(stem);
      let image: ImageSource | undefined;
      // The race's own imagery, then the shared folder, then the chosen image set
      for (const dir of [
        ...(typeof site.homedir === 'string' ? [join(site.homedir, 'imagery')] : []),
        absolute(join(site.configDirAsGiven, 'imagery')),
      ]) {
        const f = firstWithStem(dir, stem);
        if (f) {
          try {
            image = loadImage(join(dir, f));
          } catch {
            // A kind of picture printables can't use (an SVG, say) counts as none.
          }
          break;
        }
      }
      if (!image) {
        const set = settings.string('images-dir', 'Generic');
        if (!set.includes('/') && !set.includes('\\') && !set.startsWith('.')) {
          const f = websiteFiles().list(`Images/${set}`)?.filter((n) => n.startsWith(stem + '.')).sort()[0];
          if (f) image = assetImage(`Images/${set}/${f}`);
        }
      }
      found.set(stem, image);
      return image;
    },
    // Only photos in the race's photo folders print; a path elsewhere (a
    // bad import, say) is as if there were no photo
    async familyLink(racerid) {
      const code = await familyCode(site.db, racerid);
      const base = fixedUrl(site.configDir);
      return { code, url: base ? `${base}/signup?code=${code.replace('-', '')}` : null };
    },
    photoPath(p) {
      const file = racePhoto(p);
      if (!file || !photos.files.hosted) return file;
      return loaded.get(file) ?? '';
    },
    async loadPhotos(paths) {
      if (!photos.files.hosted) return;
      const next = new Map<string, ImageSource>();
      for (const p of paths) {
        const file = p ? racePhoto(p) : '';
        if (!file || next.has(file)) continue;
        const data = loaded.get(file)?.data ?? await photos.files.read(file);
        const info = data && imageInfo(data);
        if (info) next.set(file, { key: file, data: data!, ...info });
      }
      loaded = next;
    },
  };
}
