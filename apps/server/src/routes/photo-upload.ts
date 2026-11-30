// Storing an uploaded photo in the head or car repository and, if a racer is named (by
// racerid, car number or barcode), make it that racer's photo.
//
// The server doesn't process images. A browser that crops the photo itself
// (autocrop finds the face in the browser) sends the result as a second file,
// "cropped"; an upload without one keeps the photo as it came.

import { accessSync, constants } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { action, field, Refusal, refuse } from '../calls/define.ts';
import { Photos, RENDER_CROPPED, RENDER_ORIGINAL } from '../domain/photos.ts';
import { Permission } from '../session/permissions.ts';
import { barcodeToRacerId } from '../domain/racers.ts';
import { isSvgUpload, rendersToMake, storedName } from '../domain/photo-library.ts';
import { stripImageMetadata } from '../media/strip-exif.ts';

export { storedName };

const RENDER_THUMBNAIL = '200x200';
const RENDER_CHECKIN = '200x200';
const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif']);

/** The barcode a photo stand sends to test an upload; the photo isn't kept. */
const UPLOAD_TEST = 'PWDuploadtest';
/** The barcode for a photo that isn't anyone's yet. */
const UPLOAD_ONLY = 'PWDuploadonly';

export const photoUpload = action({
  name: 'photo.upload',
  permission: Permission.PhotoUpload,
  files: true,
  input: {
    repo: field.oneOf(['head', 'car'], 'head'),
    MAX_FILE_SIZE: field.int(0),
    /** Whose photo it is, by id, car number or barcode; none: nobody's yet. */
    racerid: field.optInt(),
    carnumber: field.optText(),
    barcode: field.optText(),
    /** Whether the browser makes the scaled copies itself (and wants to know which). */
    'want-renders': field.bool(false),
  },
  async run({ db, session, files }, input) {
    const repo = (await Photos.load(db, session.cwd)).repository(input.repo)!;
    const photoDir = isAbsolute(repo.directory) ? repo.directory : resolve(session.cwd, repo.directory);
    const photo = files.get('photo');
    if (!photo || photo.filename === '') refuse('no-file', 'No picture was sent.');
    if (input.MAX_FILE_SIZE > 0 && photo.data.length > input.MAX_FILE_SIZE) refuse('too-big', 'That picture is too big.');
    if (!ACCEPTED_TYPES.has(photo.type) || isSvgUpload(photo.filename, photo.type, photo.data)) {
      refuse('not-a-picture', `That isn't a picture DerbyNext can use (${photo.type || 'unknown type'}); use JPEG, PNG or GIF.`);
    }
    if (repo.directory === '') refuse('no-folder', 'No photo folder is set: choose one on Race Files.');
    const target = storedName(photo.filename, (name) => repo.files.exists(photoDir + sep + name));
    try {
      await repo.files.write(photoDir + sep + target, stripImageMetadata(photo.data), photo.type);
    } catch (err) {
      // Hosted: the race's media cap
      if (err instanceof Refusal) throw err;
      let writable = true;
      try { accessSync(photoDir, constants.W_OK); } catch { writable = false; }
      refuse('cant-save', `The picture couldn't be saved in ${photoDir}${writable ? '.' : ": DerbyNext isn't allowed to write there."}`);
    }

    const reply: {
      'filename-change'?: string; cropped?: true; warnings?: string[]; 'photo-url'?: string;
      renders?: unknown; uploaded?: string; thumbnail?: string;
    } = {};
    if (target !== photo.filename) reply['filename-change'] = target;
    // Until it's cropped, the only version of a new photo is the original.
    let pathRender = repo.lookup(RENDER_ORIGINAL)!;
    const cropped = files.get('cropped');
    if (cropped && ACCEPTED_TYPES.has(cropped.type) && !isSvgUpload(cropped.filename, cropped.type, cropped.data)) {
      const croppedRender = repo.lookup(RENDER_CROPPED)!;
      await repo.files.write(croppedRender.targetFilePath(target), stripImageMetadata(cropped.data), cropped.type);
      pathRender = croppedRender;
      reply.cropped = true;
    }

    let racerid = input.racerid ?? 0;
    if (input.racerid === undefined && input.carnumber !== undefined) {
      racerid = await db.value<number>('SELECT racerid FROM RegistrationInfo WHERE carnumber = :carno', { carno: input.carnumber }) ?? 0;
      if (!racerid) refuse('no-such-car', `No car numbered ${input.carnumber} found.`, reply);
    } else if (input.racerid === undefined && input.barcode === UPLOAD_TEST) {
      await repo.files.remove(photoDir + sep + target);
      await repo.files.remove(repo.lookup(RENDER_CROPPED)!.targetFilePath(target));
    } else if (input.racerid === undefined && input.barcode !== undefined && input.barcode !== UPLOAD_ONLY) {
      racerid = (await barcodeToRacerId(db, input.barcode, (w) => { reply.warnings = w; })).racerid;
      if (!racerid) refuse('barcode', `Barcode ${input.barcode} not recognized.`, reply);
    }

    if (racerid) {
      // The path written is one GPRM could use too, should the database be shared with it.
      const path = pathRender.filePath(target);
      await db.run(`UPDATE RegistrationInfo SET ${repo.columnName} = :photo WHERE racerid = :racerid`, { photo: path, racerid });
      reply['photo-url'] = repo.lookupOrAny(RENDER_CHECKIN)!.urlForFile(path, racerid);
    }
    if (input['want-renders'] && input.barcode !== UPLOAD_TEST) reply.renders = rendersToMake(repo, session.cwd, target);
    reply.uploaded = target;
    reply.thumbnail = repo.lookup(RENDER_THUMBNAIL)!.renderUrl(target);
    return reply;
  },
});

export const photoUploadCalls = [photoUpload] as const;
