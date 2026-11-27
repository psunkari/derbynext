# Hosted step 5: media in Cloud Storage (Nov 26, 2026) — DONE

Commits: 2d4f3ea, 79345c6 (store), 4297dbf (photos), fbbaf7d (videos, usage), c1ddd35 (replay), e052e25 (practice).
Checked at e052e25: SQLite 149 pass, schema-per-race Postgres 149 pass, hosted 179 pass; local page check clean; race-day walkthrough 21/21; build builds.

## Decisions (user quiz, Nov 26 ~12:25)
- Storage: ONE STORE, TWO BACKENDS. A folder backend (dev, tests) and a Cloud Storage backend, tested against a small stand-in GCS server. The real bucket comes in step 7.
- Serving: SIGNED URLS. The server checks who may see a photo or video, then redirects to a short-lived (15 min) signed link straight to storage. The bucket stays private (children's photos).
- Media cap: ALL MEDIA; REFUSE + WARN. Photos (with thumbnails/crops), replay videos and practice's saved race count toward races.max_media_mb. At the cap new uploads are refused; Owners see usage on Backups with a warning from 90%.
- Practice derby: BACK HOSTED, WITH A PRETEND TIMER per race.

## How it works
- media/object-store.ts: ObjectStore { put, get, delete, deletePrefix, signedUrl }. FolderStore (root folder; signed links = HMAC with a secret in <root>/.link-secret, served by server.ts at /_derbynext/media/<key>?expires&type&sig; checkLink) and GcsStore (JSON API via fetch; V4 signed links; auth: DERBYNEXT_GCS_KEY_FILE service-account JSON (JWT → token; RSA signing), else the Cloud Run metadata token + IAM signBlob — untested until step 7). mediaStore(dataDir) picks from DERBYNEXT_MEDIA ("gs://bucket" or a folder; default <data>/media); DERBYNEXT_GCS_ENDPOINT points at a stand-in. v4Canonical() is shared with the test stand-in.
- media/race-files.ts: RaceFiles { exists, stat, list, folderStatus (sync); read, write, remove, link (async); usage() }. LocalFiles = the disk (local version unchanged). HostedFiles = media index (derby_data.media: race_id, path relative to the race folder, size, written) loaded once per raceFiles() call + bytes in the store at races/<race id>/<path>; paths outside the race folder don't exist and can't be written; write() refuses 'media-cap' (409). raceFiles() picks by currentRace() (hostedDispatch puts id, folder and maxMediaMb in the race context). mediaUsage() per race.
- Photos: PhotoRepository.files for exists/mtime/list; photo-library, photo-upload, photo-edit, photos-api, family car photos (signup), snapshot export/restore read and write via files. pages/files.ts photo route: hosted → FileResult { redirect } (302, private, max-age 600) to the signed link. Printing: PrintContext.photoPath returns an ImageSource hosted, loaded per racer by loadPhotos() (render.ts withPhotos()).
- Videos: routes/videos.ts writes via raceFiles().
- Practice: domain/practice.ts saves the race (hosted → <race folder>/before-practice.json in its files; locally beside the database) and its pretend SVG photos via files; ending it restores the race and removes both. live/hosted-timers.ts HostedSimulatedTimers (started by main.ts when hosted): every 3 s finds races whose RaceInfo has simulated-timer = 1, runs a SimulatedTimer per race, each tick inside withRace(that race's context); a race that turns it off gets one more tick (disconnect) and is dropped. realTimerLastContact/noteRealTimerContact (routes/timer-message.ts) are per race.
- Replay camera queue: hosted, always in the race's settings (domain/replay.ts), never a file.
- createHostedRace({ fromFile, folder }) moves a copied race's photo/video/log folder settings into its hosted folder (tests now; local race import in step 6 — which must also copy the photos into the store). test/race-base.ts passes folder = <data>/hosted/<slug>.
- Settings hosted: photo/car-photo/video folders outside the race's folder are refused ('folder').
- Backups: api/setup-details `media: {bytes, capBytes}`; apps/web/src/setup.ts mediaUsage() shows used/cap and warns from 90%. Admin pages show media per race; SiteAdmin.remove deletes the store's races/<id>/ prefix.
- Keys use the race id, so changing a race's address doesn't move media.
- Tests: test/media-store.test.ts, test/gcs-stand-in.ts, test/hosted-media.test.ts, test/hosted-pages.test.ts (practice). The hosted replay follows media redirects (replay-harness.ts) and keeps its media folder inside the race folder.
