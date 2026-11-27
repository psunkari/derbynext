// A photo repository (racer or car photos) as a library: the picture files
// in its folder, which racers they belong to, and the changes made to it
// (upload, assign, delete, and storing a version the browser edited). Used
// by the photo page's JSON API and by DerbyNet's photo actions.
//
// The server doesn't process images: browsers crop, rotate and scale on a
// canvas and send the results (see apps/web/src/photo-work.ts). Files are
// the race's (repo.files): the disk locally, the media store when hosted.

import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type { TypedDb } from '../db/typed-db.ts';
import type { RaceFiles } from '../media/race-files.ts';
import type { PhotoRepository } from './photos.ts';
import { RENDER_CROPPED, RENDER_ORIGINAL } from './photos.ts';

const PICTURE = /(jpg|jpeg|png|gif|bmp|svg)$/i;
/** Scaled sizes the pages ask for, made ahead of time for every photo. */
const STANDARD_SIZES = ['work', '200x200', '400x400'];

/** The repository's folder, as an absolute path. */
export function photoFolder(repo: PhotoRepository, cwd: string): string {
  return isAbsolute(repo.directory) ? repo.directory : resolve(cwd, repo.directory);
}

/** The picture files in a folder, sorted by name. */
export function pictureFiles(files: RaceFiles, dir: string): string[] {
  return files.list(dir).filter((f) => PICTURE.test(f) && files.stat(join(dir, f))?.isDirectory === false)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** What's wrong with the photo folder, if anything: missing, not a folder, or not readable or writable. */
export function folderTrouble(files: RaceFiles, dir: string, shown: string): string | null {
  // Hosted, a folder in the race's folder exists as soon as a file is put in it
  if (files.hosted) return files.folderStatus(dir) === 'ok' ? null : `Directory ${shown} isn't one of this race's folders.`;
  const st = files.stat(dir);
  if (!st) return `Directory ${shown} does not exist.`;
  if (!st.isDirectory) return `Directory path ${shown} exists but is not a directory.`;
  const status = files.folderStatus(dir);
  if (status === 'readonly') return `Directory ${shown} is not writable.`;
  if (status !== 'ok') return `Directory ${shown} cannot be read.`;
  return null;
}

/** The name to store an upload under: unsafe characters replaced, and not clashing with an existing file. */
export function storedName(uploadName: string, exists: (name: string) => boolean): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(uploadName.replace(/\+/g, ' '));
  } catch {
    decoded = uploadName;
  }
  const name = decoded.slice(decoded.lastIndexOf('/') + 1).replace(/[^-a-zA-Z0-9 .]+/g, '_');
  let target = name;
  for (let attempt = 1; exists(target); ++attempt) {
    const dot = name.lastIndexOf('.');
    target = dot < 0 ? `${name}_${attempt}` : `${name.slice(0, dot)}_${attempt}${name.slice(dot)}`;
  }
  return target;
}

/** Whether an uploaded file looks like an SVG (by extension, MIME type, or content). */
export function isSvgUpload(filename: string, type: string, data: Buffer): boolean {
  if (/\.svgz?$/i.test(filename.trim()) || type.toLowerCase().includes('svg')) return true;
  const head = data.subarray(0, 1024).toString('utf8');
  return /<svg[\s>]/i.test(head);
}

export interface RenderToMake {
  label: string;
  max_width: number;
  max_height: number;
  /** The version to scale from: "original" or "cropped". */
  from: string;
}

/**
 * Scaled renders of this photo that don't exist yet: the standard sizes plus
 * any other size the repository already keeps (a folder like "100x100").
 */
export function rendersToMake(repo: PhotoRepository, cwd: string, imageName: string): RenderToMake[] {
  const dir = photoFolder(repo, cwd);
  const labels = new Set(STANDARD_SIZES);
  for (const name of repo.files.list(dir)) {
    if (/^\d+x\d+$/.test(name) && repo.files.stat(join(dir, name))?.isDirectory) labels.add(name);
  }
  const cropped = repo.lookup(RENDER_CROPPED)!;
  const original = repo.lookup(RENDER_ORIGINAL)!;
  const exists = (p: string) => repo.fileExists(isAbsolute(p) ? p : resolve(cwd, p));
  const result: RenderToMake[] = [];
  for (const label of labels) {
    const render = repo.lookup(label);
    if (!render || (render.maxWidth === 0 && render.maxHeight === 0)) continue;
    if (exists(render.filePath(imageName))) continue;
    // Scaled renders come from the cropped version when there is one and the
    // render is defined that way; "work" always comes from the original.
    const from = render.antecedent === RENDER_CROPPED && exists(cropped.filePath(imageName)) ? RENDER_CROPPED : RENDER_ORIGINAL;
    if (!exists((from === RENDER_CROPPED ? cropped : original).filePath(imageName))) continue;
    result.push({ label, max_width: render.maxWidth, max_height: render.maxHeight, from });
  }
  return result;
}

/** Makes this the racer's photo (its cropped version, if there is one), or clears it (photo null). False if there's no such photo. */
export async function assignPhoto(db: TypedDb, repo: PhotoRepository, racerid: number, photo: string | null): Promise<boolean> {
  if (photo !== null && photo.length > 0) {
    const path = repo.lookup(RENDER_CROPPED)!.findOrMakeImageFile(photo);
    if (!path) return false;
    await db.run(`UPDATE RegistrationInfo SET ${repo.columnName} = :photo WHERE racerid = :racerid`, { photo: path, racerid });
  } else {
    await db.run(`UPDATE RegistrationInfo SET ${repo.columnName} = '' WHERE racerid = :racerid`, { racerid });
  }
  return true;
}

async function deleteFileEverywhere(files: RaceFiles, dir: string, baseName: string): Promise<void> {
  for (const filename of files.list(dir)) {
    const full = dir + sep + filename;
    if (filename === baseName) {
      try { await files.remove(full); } catch { /* ignore */ }
    } else if (files.stat(full)?.isDirectory) {
      await deleteFileEverywhere(files, full, baseName);
    }
  }
}

/** Deletes a photo and every version of it, and takes it away from any racer who had it. */
export async function deletePhoto(db: TypedDb, repo: PhotoRepository, cwd: string, photo: string): Promise<void> {
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  for (const render of repo.renders.values()) {
    const path = abs(render.filePath(photo));
    if (repo.files.exists(path)) { try { await repo.files.remove(path); } catch { /* ignore */ } }
  }
  await deleteFileEverywhere(repo.files, abs(repo.directory), photo);
  const name = photo.slice(photo.lastIndexOf('/') + 1);
  const column = repo.columnName;
  const unassign = (await db.all<{ racerid: number; photo: string | null }>(
    `SELECT racerid, ${column} AS photo FROM RegistrationInfo WHERE ${column} LIKE :imagefile`,
    { imagefile: '%' + name },
  ))
    .filter((row) => {
      const p = row.photo ?? '';
      return p.slice(p.lastIndexOf('/') + 1) === name;
    })
    .map((row) => Number(row.racerid));
  if (unassign.length > 0) await db.exec(`UPDATE RegistrationInfo SET ${column} = '' WHERE racerid IN (${unassign.join(',')})`);
}

/**
 * Removes this photo from every render folder but the given render's own:
 * the versions derived from it. (For the original, whose folder is the
 * repository itself, that's every other version, the cropped one included.)
 */
async function deleteDependents(repo: PhotoRepository, cwd: string, renderLabel: string, imageName: string): Promise<void> {
  const abs = (p: string) => resolve(isAbsolute(p) ? p : resolve(cwd, p));
  const dir = abs(repo.directory);
  const own = abs(repo.lookup(renderLabel)!.directory);
  for (const name of repo.files.list(dir)) {
    const sub = join(dir, name);
    if (repo.files.stat(sub)?.isDirectory && sub !== own) await repo.files.remove(join(sub, imageName));
  }
}

/**
 * Stores a version of a photo the browser made: "original" (rotated: replaces
 * it), "cropped", or a scaled render such as "200x200". Versions made from
 * the one replaced are removed, and racers' records follow the cropped or
 * original version. Returns the scaled versions now missing.
 */
export async function storeEditedPhoto(db: TypedDb, repo: PhotoRepository, cwd: string, imageName: string,
  renderLabel: string, data: Buffer): Promise<RenderToMake[]> {
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  const target = repo.lookup(renderLabel)!;
  const original = repo.lookup(RENDER_ORIGINAL)!;
  const cropped = repo.lookup(RENDER_CROPPED)!;
  await repo.files.write(abs(target.targetFilePath(imageName)), data, contentType(imageName));
  if (renderLabel === RENDER_ORIGINAL) {
    // A rotated photo: every version made from the old one is stale, and
    // racers shown the cropped version go back to the (new) original.
    await deleteDependents(repo, cwd, RENDER_ORIGINAL, imageName);
    await db.run(`UPDATE RegistrationInfo SET ${repo.columnName} = :original WHERE ${repo.columnName} = :cropped`,
      { original: original.filePath(imageName), cropped: cropped.filePath(imageName) });
  } else if (renderLabel === RENDER_CROPPED) {
    await deleteDependents(repo, cwd, RENDER_CROPPED, imageName);
    await db.run(`UPDATE RegistrationInfo SET ${repo.columnName} = :cropped WHERE ${repo.columnName} = :original`,
      { cropped: cropped.filePath(imageName), original: original.filePath(imageName) });
  }
  return rendersToMake(repo, cwd, imageName);
}

/** The type to keep a picture as, by its name. */
export function contentType(name: string): string {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml',
    webm: 'video/webm', mp4: 'video/mp4', mkv: 'video/x-matroska', mov: 'video/quicktime', json: 'application/json' } as Record<string, string>)[ext]
    ?? 'application/octet-stream';
}

/** A good name for a file in the repository: no folders, nothing hidden. */
export function isPlainName(name: string): boolean {
  return name !== '' && name === basename(name) && !name.startsWith('.') && !/[/\\]/.test(name);
}
