// action.photo.edit: a photo the browser has edited (cropped or rotated) or
// scaled, sent back as image data. Browsers do the image work; the server
// stores files and keeps racers' records pointing at the right version.
//
//   repo        "head" or "car"
//   image_name  the photo's file name in the repository
//   render      "original" (a rotated photo replaces the original),
//               "cropped" (the cropped version), or a scaled render's label
//               such as "work" or "200x200"
//   image       the file
//
// The reply lists the scaled versions of this photo that are now missing
// ("renders"), so the browser can make them; see js/photo-renders.js.

import { basename, isAbsolute, resolve } from 'node:path';
import { action, field, notAuthorized, refuse } from '../calls/define.ts';
import { isSvgUpload, storeEditedPhoto } from '../domain/photo-library.ts';
import { Photos, RENDER_CROPPED, RENDER_ORIGINAL } from '../domain/photos.ts';
import { Permission } from '../session/permissions.ts';

export { rendersToMake } from '../domain/photo-library.ts';
export type { RenderToMake } from '../domain/photo-library.ts';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif']);

export const photoEdit = action({
  name: 'photo.edit',
  // Scaled copies can come from the photo stand too; edits only from those who assign photos
  permission: Permission.AssignRacerImage | Permission.PhotoUpload,
  files: true,
  input: { repo: field.oneOf(['head', 'car'], 'head'), image_name: field.text(), render: field.text() },
  async run({ db, session, files, hasPermission }, input) {
    const isEdit = input.render === RENDER_ORIGINAL || input.render === RENDER_CROPPED;
    if (isEdit && !hasPermission(Permission.AssignRacerImage)) notAuthorized();
    const repo = (await Photos.load(db, session.cwd)).repository(input.repo)!;
    if (repo.directory === '') refuse('repo', 'No photo folder is set.');
    const name = input.image_name;
    if (name === '' || name !== basename(name) || name.startsWith('.')) refuse('image_name', 'Bad image name.');
    const target = repo.lookup(input.render);
    if (!target) refuse('render', `No render ${input.render}.`);
    const image = files.get('image');
    if (!image || !IMAGE_TYPES.has(image.type) || isSvgUpload(image.filename || name, image.type, image.data)) {
      refuse('image', 'An image (png, jpeg or gif) is needed.');
    }

    const abs = (p: string) => (isAbsolute(p) ? p : resolve(session.cwd, p));
    if (!repo.fileExists(abs(repo.lookup(RENDER_ORIGINAL)!.filePath(name)))) refuse('nosuchfile', `Image ${name} not found.`);
    return {
      renders: await storeEditedPhoto(db, repo, session.cwd, name, input.render, image.data),
      'cache-breaker': Math.floor(Date.now() / 1000),
    };
  },
});

export const photoEditCalls = [photoEdit] as const;
