// Files served by addresses with a path after them:
//
//   /photo/<repo>/file/<render>/<basename>/<cache-breaker>
//   /photo/<repo>/racer/<racerid>[/<render>]/<cache-breaker>
//   (DerbyNet's /photo/info/<raceinfo key>/... served the file any setting
//   named, so anyone could read files from disk; nothing uses it, so it's gone)
//   /image/<stem>      (emblem, logos: from the race's folder or the image set)

import { readdirSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { hosted } from '../db/race-db.ts';
import { TypedDb } from '../db/typed-db.ts';
import { familyRacers, isFamilyKey, signupOpen } from '../domain/families.ts';
import { publicPhones, votingOpen } from '../domain/phones.ts';
import { Photos } from '../domain/photos.ts';
import { websiteFiles } from '../http/static-files.ts';
import { siteOrigin } from '../http/account-routes.ts';
import { SIGNED_URL_SECONDS } from '../media/object-store.ts';
import type { RaceFiles } from '../media/race-files.ts';
import { cookieValue } from '../session/node-sessions.ts';
import { Permission } from '../session/permissions.ts';
import type { PageContext } from './pages.ts';

export type FileResult =
  | { file: string; maxAge: number }
  /** A file from the website folder (or the single-file build's assets). */
  | { asset: string; maxAge: number }
  /** Made for this request */
  | { body: Buffer; headers: Record<string, string> }
  /** Hosted media: a signed link to the media store (maxAge: how long the browser may reuse the redirect) */
  | { redirect: string; maxAge: number }
  | { status: number; text: string };

export interface FileRoute {
  /** e.g. "photo", served at /photo/... */
  script: string;
  /** null: not this route's file. readAsset reads a file that comes with DerbyNext, by its path in the website folder. */
  serve(ctx: PageContext, pathInfo: string, readAsset: (path: string) => Buffer | undefined):
    FileResult | null | Promise<FileResult | null>;
}

const ONE_DAY = 86400;

const TWO_MINUTES = 120;

const PHOTO_READ_PERMS =
  Permission.ViewRaceResults | Permission.PresentAwards | Permission.PhotoUpload | Permission.CheckInRacers | Permission.AssignRacerImage;

/** pseudo_mime_content_type(), for the file types these routes hand out. */
export function contentType(path: string): string {
  const types: Record<string, string> = {
    '.png': 'image/png', '.jpe': 'image/jpeg', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.gif': 'image/gif',
    '.bmp': 'image/bmp', '.ico': 'image/vnd.microsoft.icon', '.tiff': 'image/tiff', '.tif': 'image/tiff',
    '.svg': 'image/svg+xml', '.svgz': 'image/svg+xml', '.webp': 'image/webp',
    '.mp3': 'audio/mpeg', '.mov': 'video/quicktime', '.webm': 'video/webm', '.pdf': 'application/pdf',
  };
  return types[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

function absolute(ctx: PageContext, p: string): string {
  return isAbsolute(p) ? p : resolve(ctx.cwd, p);
}

/** The first file in dir named stem.<anything>, in the order PHP's glob() returns them. */
function firstWithStem(dir: string, stem: string, disallowSvg = false): string | undefined {
  try {
    return readdirSync(dir)
      .filter((f) => f.startsWith(stem + '.') && (!disallowSvg || !/\.svgz?$/i.test(f)))
      .sort()[0];
  } catch {
    return undefined;
  }
}

/** A race's media file: sent from the disk, or (hosted) a redirect to a signed link to the media store. */
async function served(ctx: PageContext, files: RaceFiles, file: string): Promise<FileResult> {
  if (!files.hosted) return { file, maxAge: ONE_DAY };
  const link = await files.link(file, siteOrigin(ctx.req), contentType(file));
  if (!link) return { status: 404, text: 'No file path\n' };
  return 'url' in link ? { redirect: link.url, maxAge: SIGNED_URL_SECONDS - 300 } : { file: link.file, maxAge: ONE_DAY };
}

async function mayReadHostedCarPhoto(ctx: PageContext, parts: string[]): Promise<boolean> {
  const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
  if ((perms & PHOTO_READ_PERMS) !== 0) return true;
  if (!publicPhones(ctx.settings)) return false;
  const ballotPw = ctx.settings.string('ballot_password', '');
  if (votingOpen(ctx.settings) && (ballotPw === '' || Boolean(ctx.session.okToVote))) return true;
  const family = cookieValue(ctx.req.headers.cookie, 'dn_family');
  if (!isFamilyKey(family)) return false;
  const racers = await familyRacers(ctx.db, family);
  if (parts[2] === 'racer') {
    return racers.some((r) => String(r.racerid) === (parts[3] ?? ''));
  }
  if (parts[2] === 'file') {
    let name: string;
    try {
      name = decodeURIComponent((parts[4] ?? '').replace(/\+/g, ' '));
    } catch {
      return false;
    }
    return racers.some((r) => Boolean(r.carphoto) && basename(r.carphoto!) === name);
  }
  return false;
}

export const photoRoute: FileRoute = {
  script: 'photo',
  async serve(ctx, pathInfo) {
    const parts = pathInfo.split('/');
    const db = ctx.db;
    if (parts[2] !== 'file' && parts[2] !== 'racer') return { status: 404, text: 'Malformed URL\n' };
    if (hosted() && parts[1] === 'head') {
      const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
      if ((perms & PHOTO_READ_PERMS) === 0) {
        return { status: 403, text: 'Not authorized.\n' };
      }
    } else if (hosted() && parts[1] === 'car') {
      if (!await mayReadHostedCarPhoto(ctx, parts)) {
        return { status: 403, text: 'Not authorized.\n' };
      }
    }
    const repo = (await Photos.load(db, ctx.cwd)).repository(parts[1]);
    if (!repo) return { status: 404, text: 'No such repository\n' };

    const renderLabel = parts[2] === 'file' ? parts[3] : parts.length > 5 ? parts[4] : undefined;
    const render = renderLabel === undefined ? undefined : repo.lookup(renderLabel);
    if (renderLabel !== undefined && !render) return { status: 404, text: 'No such render\n' };

    let found: ReturnType<NonNullable<typeof render>['findImageFile']>;
    if (parts[2] === 'racer') {
      const row = await db.one<{ path: string | null }>(
        `SELECT ${repo.columnName} AS path FROM RegistrationInfo WHERE racerid = :racerid`,
        { racerid: parts[3] ?? '' },
      );
      const path = String(row?.path ?? '');
      if (!path) return { asset: 'img/1x1.png', maxAge: ONE_DAY };  // no photo: a transparent pixel
      if (!render) {
        // The photo as the racer's row names it, if it's in the repository's folder
        const file = absolute(ctx, path);
        return repo.recognizedPath(file) ? await served(ctx, repo.files, file) : { status: 404, text: 'No file path\n' };
      }
      found = render.findImageFile(basename(path));
    } else {
      let name: string;
      try {
        name = decodeURIComponent((parts[4] ?? '').replace(/\+/g, ' '));
      } catch {
        return { status: 404, text: 'Malformed URL\n' };
      }
      if (name.includes('/') || name.includes(sep) || name === '..') return { status: 404, text: 'No file path\n' };
      found = render!.findImageFile(name);
    }
    if (found === null) return { status: 404, text: 'No file path\n' };
    // Scaled copies are made by browsers when photos are edited. For one
    // that's missing, the larger picture is sent and the browser scales it.
    return await served(ctx, repo.files, absolute(ctx, typeof found === 'string' ? found : found.unscaled));
  },
};

export const imageRoute: FileRoute = {
  script: 'image',
  async serve(ctx, pathInfo) {
    const parts = pathInfo.split('/');
    if (parts.length !== 2 || parts[1] === '' || parts[1].includes('\\') || parts[1].startsWith('.')) {
      return { status: 404, text: '' };
    }
    const stem = parts[1];
    const isHosted = hosted();
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    const mayReadRaceImagery = !isHosted
      || (perms & (PHOTO_READ_PERMS | Permission.SetUp)) !== 0
      || (publicPhones(ctx.settings) && (signupOpen(ctx.settings) || votingOpen(ctx.settings)))
      || (isFamilyKey(cookieValue(ctx.req.headers.cookie, 'dn_family'))
          && (await familyRacers(ctx.db, cookieValue(ctx.req.headers.cookie, 'dn_family')!)).length > 0);
    if (mayReadRaceImagery) {
      // Hosted races never fall back to the server's shared configDir/imagery across tenants, nor serve custom SVG inline.
      const folders = [
        ...(typeof ctx.site.homedir === 'string' ? [join(ctx.site.homedir, 'imagery')] : []),
        ...(isHosted ? [] : [absolute(ctx, join(ctx.site.configDirAsGiven, 'imagery'))]),
      ];
      for (const dir of folders) {
        const f = firstWithStem(dir, stem, true);
        if (f) return { file: join(dir, f), maxAge: TWO_MINUTES };
      }
    }
    const set = ctx.settings.string('images-dir', 'Generic');
    if (set.includes('/') || set.includes('\\') || set.startsWith('.')) return { status: 404, text: "Can't read file." };
    const f = websiteFiles().list(`Images/${set}`)?.filter((n) => n.startsWith(stem + '.')).sort()[0];
    return f ? { asset: `Images/${set}/${f}`, maxAge: TWO_MINUTES } : { status: 404, text: "Can't read file." };
  },
};

export const FILE_ROUTES: FileRoute[] = [photoRoute, imageRoute];
