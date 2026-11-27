// Saving the replay camera's recordings (Settings → Upload replay videos) in
// the race's videos folder: on the disk locally, in the media store when
// hosted (where they count toward the race's media cap).

import { basename, isAbsolute, join, resolve } from 'node:path';
import { action, Refusal, refuse } from '../calls/define.ts';
import { contentType } from '../domain/photo-library.ts';
import { raceFiles } from '../media/race-files.ts';
import { currentSchema } from '../db/schema.ts';
import { Permission } from '../session/permissions.ts';

const VIDEO_NAME = /^[A-Za-z0-9 _.,()-]+\.(mkv|webm|mp4)$/;

export const videoUpload = action({
  name: 'video.upload',
  permission: Permission.ControlRace | Permission.TimerMessage,
  ready: currentSchema,
  files: true,
  input: {},
  async run({ settings, session, files }) {
    const video = files.get('video');
    if (!video || video.data.length === 0) refuse('no-file', 'No video was sent.');
    const name = basename(video.filename);
    if (!VIDEO_NAME.test(name)) refuse('bad-name', `${name} isn't a video name DerbyNext keeps.`);
    const dir = settings.string('video-directory', '');
    if (dir === '') refuse('no-folder', 'No videos folder is set: choose one on Settings.');
    const folder = isAbsolute(dir) ? dir : resolve(session.cwd, dir);
    try {
      await (await raceFiles()).write(join(folder, name), video.data, contentType(name));
    } catch (err) {
      if (err instanceof Refusal) throw err;
      refuse('cant-save', `The video couldn't be saved in ${folder}: ${(err as Error).message}`);
    }
    return { saved: name };
  },
});

export const videoCalls = [videoUpload] as const;
