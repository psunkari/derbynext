// JSON for the Racer Photos and Car Photos page (/photos): the library of
// photos and racers, and uploading, assigning, deleting and editing photos.
// The browser does the image work (crop, rotate, scale) and sends results;
// see apps/web/src/photos.ts and photo-work.ts.

import { isAbsolute, resolve, sep } from 'node:path';
import type { AppContext } from '../app-context.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import {
  assignPhoto, contentType, deletePhoto, folderTrouble, isPlainName, isSvgUpload, photoFolder, pictureFiles, rendersToMake, storedName,
  storeEditedPhoto,
} from '../domain/photo-library.ts';
import type { PhotoRepository } from '../domain/photos.ts';
import { Photos, RENDER_CROPPED, RENDER_ORIGINAL } from '../domain/photos.ts';
import { FULL_NAME, mangledName } from '../domain/racing.ts';
import { recordAction } from '../domain/racers.ts';
import { hasPermission, loadSession, openSessionDatabase } from '../http/middleware.ts';
import type { UploadedFile } from '../http/multipart.ts';
import { parseMultipart } from '../http/multipart.ts';
import { BodyTooLargeError, sendJson } from '../http/router.ts';
import type { HttpContext, Router } from '../http/router.ts';
import type { ChangeFeed } from '../live/change-feed.ts';
import { stripImageMetadata } from '../media/strip-exif.ts';
import { Permission } from '../session/permissions.ts';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif']);
/** Phone cameras make big pictures; this is plenty. */
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;

export interface LibraryRacer {
  racerid: number;
  carnumber: number | string | null;
  name: string;
  carname: string;
  className: string;
  /** The photo's file name, if the racer has one */
  photo: string | null;
  /** The racer's photo isn't in the folder any more */
  lost: boolean;
}

export interface PhotoLibrary {
  repo: 'head' | 'car';
  /** The folder, as configured */
  folder: string;
  writable: boolean;
  /** What's wrong with the folder, if anything */
  trouble: string | null;
  /** For photo URLs: changes when photos may have changed */
  cacheBreaker: number;
  groupLabel: string;
  racers: LibraryRacer[];
  photos: { name: string; assignedTo: number[] }[];
}

export async function photoLibrary(db: TypedDb, settings: Settings, repo: PhotoRepository, cwd: string): Promise<PhotoLibrary> {
  const dir = photoFolder(repo, cwd);
  const trouble = repo.directory === '' ? 'No photo folder is set (Settings).' : folderTrouble(repo.files, dir, repo.directory);
  const files = pictureFiles(repo.files, dir);
  const fileSet = new Set(files);
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const rows = await db.all<{
    racerid: number; carnumber: number | string | null; firstname: string; lastname: string;
    carname: string | null; class: string | null; photo: string | null;
  }>(`SELECT racerid, carnumber, firstname, lastname, carname, class, ${repo.columnName} AS photo`
    + ' FROM RegistrationInfo LEFT JOIN Classes ON RegistrationInfo.classid = Classes.classid'
    + ' ORDER BY lastname, firstname');
  const assigned = new Map<string, number[]>();
  const racers = rows.map((r): LibraryRacer => {
    const path = r.photo ?? '';
    const name = path === '' ? null : path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
    if (name !== null) assigned.set(name, [...(assigned.get(name) ?? []), r.racerid]);
    return {
      racerid: r.racerid,
      carnumber: r.carnumber,
      name: mangledName(r, nameStyle),
      carname: r.carname ?? '',
      className: r.class ?? '',
      photo: name,
      lost: name !== null && !fileSet.has(name),
    };
  });
  return {
    repo: repo.name === 'car' ? 'car' : 'head',
    folder: repo.directory,
    writable: trouble === null,
    trouble,
    cacheBreaker: Date.now(),
    groupLabel: settings.labels().group.singular,
    racers,
    photos: files.map((name) => ({ name, assignedTo: assigned.get(name) ?? [] })),
  };
}

export function registerPhotosApi(router: Router, app: AppContext, changes?: ChangeFeed): void {
  /** The session's race and repository, if it may do this; otherwise replies and returns null. */
  const open = async (ctx: HttpContext, permission: number, repoName: string | null) => {
    const { session, setCookies } = await loadSession(app, ctx.req);
    if (!hasPermission(session, permission)) {
      sendJson(ctx.res, 403, { error: 'forbidden', message: 'Not authorized to manage photos.' });
      return null;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(ctx.res, 503, { error: 'not-configured', message: 'Race database not configured.' });
      return null;
    }
    const repo = (await Photos.load(dbCtx.db, session.cwd)).repository(repoName === 'car' ? 'car' : 'head');
    if (!repo) {
      sendJson(ctx.res, 400, { error: 'repo', message: 'No such photo repository.' });
      return null;
    }
    const headers: Record<string, string | string[]> = {};
    if (setCookies.length) headers['set-cookie'] = setCookies;
    return { session, headers, repo, ...dbCtx };
  };

  const readJson = async (ctx: HttpContext): Promise<Record<string, unknown> | null> => {
    try {
      const v: unknown = JSON.parse((await ctx.readBody()).toString('utf8') || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };

  const readForm = async (ctx: HttpContext) => {
    try {
      const body = await ctx.readBody(MAX_UPLOAD_BYTES);
      return parseMultipart(body, String(ctx.req.headers['content-type'] ?? ''));
    } catch (err) {
      if (err instanceof BodyTooLargeError) return 'too-large' as const;
      return null;
    }
  };

  router.get('/api/photos', async (ctx) => {
    const o = await open(ctx, Permission.AssignRacerImage, ctx.url.searchParams.get('repo'));
    if (!o) return;
    sendJson(ctx.res, 200, await photoLibrary(o.db, o.settings, o.repo, o.session.cwd), o.headers);
  });

  // Upload one photo (field "photo"; optionally "racerid" to make it theirs)
  router.post('/api/photos/upload', async (ctx) => {
    const form = await readForm(ctx);
    if (form === 'too-large') {
      sendJson(ctx.res, 413, { error: 'too-large', message: 'That picture is too big (40 MB at most).' });
      return;
    }
    const o = await open(ctx, Permission.PhotoUpload, form?.fields.get('repo') ?? null);
    if (!o) return;
    const photo: UploadedFile | undefined = form?.files.get('photo');
    if (!photo || photo.data.length === 0) {
      sendJson(ctx.res, 400, { error: 'no-file', message: 'No picture was sent.' }, o.headers);
      return;
    }
    if (!IMAGE_TYPES.has(photo.type) || isSvgUpload(photo.filename, photo.type, photo.data)) {
      sendJson(ctx.res, 415, { error: 'type', message: `${photo.filename || 'That file'} isn’t a JPEG, PNG or GIF picture.` }, o.headers);
      return;
    }
    const dir = photoFolder(o.repo, o.session.cwd);
    const trouble = o.repo.directory === '' ? 'No photo folder is set (Settings).' : folderTrouble(o.repo.files, dir, o.repo.directory);
    if (trouble) {
      sendJson(ctx.res, 409, { error: 'folder', message: trouble }, o.headers);
      return;
    }
    const name = storedName(photo.filename || 'photo.jpg', (n) => o.repo.files.exists(dir + sep + n));
    await o.repo.files.write(dir + sep + name, stripImageMetadata(photo.data), contentType(name));
    await recordAction(o.db, { action: 'photo.upload', repo: o.repo.name, photo: name });
    const racerid = Number(form?.fields.get('racerid') ?? 0);
    if (Number.isInteger(racerid) && racerid > 0) await assignPhoto(o.db, o.repo, racerid, name);
    changes?.publish('photo.upload');
    sendJson(ctx.res, 200, { name, renders: rendersToMake(o.repo, o.session.cwd, name) }, o.headers);
  });

  router.post('/api/photos/assign', async (ctx) => {
    const body = await readJson(ctx);
    const o = await open(ctx, Permission.AssignRacerImage, typeof body?.['repo'] === 'string' ? body['repo'] : null);
    if (!o) return;
    const racerid = Number(body?.['racerid']);
    const photo = body?.['photo'];
    if (!Number.isInteger(racerid) || racerid <= 0 || (photo !== null && (typeof photo !== 'string' || !isPlainName(photo)))) {
      sendJson(ctx.res, 400, { error: 'invalid-input', message: 'Expected racerid and photo (a file name, or null).' }, o.headers);
      return;
    }
    await recordAction(o.db, { action: 'photo.assign', repo: o.repo.name, racer: racerid, photo: photo ?? '' });
    if (!await assignPhoto(o.db, o.repo, racerid, photo)) {
      sendJson(ctx.res, 404, { error: 'nosuchfile', message: `There's no photo ${photo}.` }, o.headers);
      return;
    }
    changes?.publish('photo.assign');
    sendJson(ctx.res, 200, await photoLibrary(o.db, o.settings, o.repo, o.session.cwd), o.headers);
  });

  router.post('/api/photos/delete', async (ctx) => {
    const body = await readJson(ctx);
    const o = await open(ctx, Permission.AssignRacerImage, typeof body?.['repo'] === 'string' ? body['repo'] : null);
    if (!o) return;
    const photo = body?.['photo'];
    if (typeof photo !== 'string' || !isPlainName(photo)) {
      sendJson(ctx.res, 400, { error: 'invalid-input', message: 'Expected a photo file name.' }, o.headers);
      return;
    }
    await recordAction(o.db, { action: 'photo.delete', repo: o.repo.name, photo });
    await deletePhoto(o.db, o.repo, o.session.cwd, photo);
    changes?.publish('photo.delete');
    sendJson(ctx.res, 200, await photoLibrary(o.db, o.settings, o.repo, o.session.cwd), o.headers);
  });

  // A version of a photo the browser made: rotated ("original"), cropped, or scaled
  router.post('/api/photos/edit', async (ctx) => {
    const form = await readForm(ctx);
    if (form === 'too-large') {
      sendJson(ctx.res, 413, { error: 'too-large', message: 'That picture is too big.' });
      return;
    }
    const render = form?.fields.get('render') ?? '';
    const isEdit = render === RENDER_ORIGINAL || render === RENDER_CROPPED;
    // Scaled copies come from uploads too, which photo uploaders may make
    const o = await open(ctx, isEdit ? Permission.AssignRacerImage : Permission.AssignRacerImage | Permission.PhotoUpload,
      form?.fields.get('repo') ?? null);
    if (!o) return;
    const name = form?.fields.get('name') ?? '';
    const image = form?.files.get('image');
    if (!isPlainName(name) || !o.repo.lookup(render) || !image || !IMAGE_TYPES.has(image.type)) {
      sendJson(ctx.res, 400, { error: 'invalid-input', message: 'Expected name, render and an image.' }, o.headers);
      return;
    }
    const original = o.repo.lookup(RENDER_ORIGINAL)!.filePath(name);
    if (!o.repo.fileExists(isAbsolute(original) ? original : resolve(o.session.cwd, original))) {
      sendJson(ctx.res, 404, { error: 'nosuchfile', message: `There's no photo ${name}.` }, o.headers);
      return;
    }
    if (isEdit) await recordAction(o.db, { action: 'photo.edit', repo: o.repo.name, photo: name, render });
    const renders = await storeEditedPhoto(o.db, o.repo, o.session.cwd, name, render, stripImageMetadata(image.data));
    if (isEdit) changes?.publish('photo.edit');
    sendJson(ctx.res, 200, { renders, cacheBreaker: Date.now() }, o.headers);
  });
}
