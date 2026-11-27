# Hosted DerbyNext: things left for later

Deferred on purpose while building the hosted version. Each item names the step that picks it up (steps from `plan.md`). Tick items off here when done, with the commit.

## Files and data
- [x] Session store in Postgres (6d87087). Race Files → account races + "Backups" (6d87087, ba6c23a, 7034605). Undo keyed by location() (64a0027, 5606f2d). Practice derby hosted (e052e25). Per-race time zone (7034605).
- [x] **Snapshots**: restore works on Postgres (afb9375; refused past the racer cap, 59b420b; photos via the store, 4297dbf). "Download Race (.zip)" (SQLite + photos) and `.sqlite`/`.zip` import (2f99345).
- [ ] **Opening DerbyNet databases** (schema 8+): not offered hosted. Decide whether hosted needs it.
- [x] **Local race import** copies the race's photos into the media store (`POST /api/race/import`, 2f99345; `createHostedRace({fromFile})` stays for tests).
- [x] **Race date**: shown/edited on Plan the Race; one-time 30-day extension on Backups (Owners only); 30-day retention job + 7-day warning emails (4adb845).
- [ ] **Accounts and personal data**: deleting an account (and races it owns); whether volunteers' account emails count under the 30-days rule. Decide with the user. Step 6.
- [ ] **Tighten the Postgres schema**: boolean flags, timestamptz, CITEXT check (the replay compares both databases until then).

## Deployment and scale (step 7)
- [x] **Migrations for the shared tables**: `ensureSharedSchema()` runs non-destructive `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` migrations when `meta.version` changes (without `DERBYNEXT_PG_REBUILD=1`).
- [ ] **Race connections**: one pool per race (idle 10 s); check Cloud SQL limits or move to a shared pool that sets derby.race_id per checkout.
- [ ] **Speed on Postgres**: ~2–3x slower per request than SQLite (round trips; per-request account/device lookups; racer-cap COUNT; media index query). Measure on Cloud SQL; cache per request where it shows.
- [ ] **Postgres 15+** (security_invoker views).
- [x] **Real email and Google**: `ResendMailer` when `DERBYNEXT_RESEND_API_KEY` is set (`defaultMailer()`), falling back to `LogMailer`; Google OAuth via `DERBYNEXT_GOOGLE_CLIENT_ID/SECRET`.
- [x] **Abuse limits**: sliding-window `RateLimiter` on `/account/link`, `/account/google/callback`, `/account/new-race`, `/people/invite`, `/devices/pair`. (Cleanups: expired `account_sessions`, `devices`, `admin_grants` still to schedule.)
- [x] **IAP in front of /admin**: `DERBYNEXT_REQUIRE_IAP=1` requires `x-goog-authenticated-user-email` or `x-goog-iap-jwt-assertion` alongside `DERBYNEXT_ADMIN_EMAILS`.
- [x] **Live change feed across instances**: `ChangeFeed` uses Postgres `LISTEN`/`NOTIFY` (`derbynext_changes`) when hosted.
- [x] **One simulated-timer runner per race**: `HostedSimulatedTimers` acquires `pg_try_advisory_lock` per race.
- [ ] **IAM signBlob signing** (Cloud Run without a key file) is written but untested; or keep a key in Secret Manager.
- [ ] **A hosted race's folder on disk** holds only logs now (and the dev folder store): move logs to the store or Cloud Logging (Cloud Run disks are ephemeral).
- [ ] **Photo redirects**: one redirect per photo URL (kept 10 minutes); busy pages make many. Consider signed links in page data or a CDN if it shows.
- [ ] **Folder store secret** is per folder: several instances with a folder store need a shared secret (only without Cloud Storage).
- [ ] **Hosted race-day walkthrough**: Browser Timer on a paired Timer device (scripts/browser-timer-check.mjs fakes Web Serial), a paired display, account sign-in, practice with the per-race pretend timer.
- [ ] **Programs that sign in with role passwords** (DerbyNet's Java timer, photo stand apps) can't hosted: a device key per paired device, or not supported — ask the user.
- [ ] **Hosted account, role and device looked up per request** (3–5 queries): cache per request if it shows.

## Product and UI polish
- [ ] Server-machine things still visible hosted: About page (server URLs and folders), Timer Test's local-timer log, the photo/video folder fields in Settings (hide them).
- [ ] People/Devices/new-race/admin pages are plain server-drawn forms: restyle together.
- [ ] Two kinds of screen identification (Screens page "identify" code vs. pairing): consider pairing from the Screens page.
- [ ] Photo station lands on Mobile Check-In: a photo-only page would be cleaner.
- [~] Deleting a race: the site admin can (5ae0b05, with media fbbaf7d). Still open: an Owner deleting their own race (decided as an Owner's right) — add with the same confirm.
- [ ] QR phones at a pending race (Mobile Check-In, finish line without signing in) are shut out until approval. Probably fine.
- [~] Requests nobody answers: listed first on /admin; no reminder email, no expiry.
- [ ] Club is free text on the request, separate from Plan the Race's club kind.
- [ ] scripts/races.ts doesn't write the admin log (log as "script", or retire it once IAP is in front of /admin).
- [ ] Changing a race's address leaves paired devices and sessions behind and breaks old links: consider a redirect from the old address for a while.
- [ ] Owners' own actions (role changes, unpairing) aren't logged: a race activity log if wanted.

## Tests
- [ ] Old test races pile up on the test Postgres (races, accounts, sign-in, invites, devices, admin, media rows): a cleanup in test:pg or the harness.
- [ ] Postgres in the workspace stops between replies: restart with pg_ctl (README).

## Fixed on the way (for the record)
- Promises used as conditions were always true: ballot password check, "is the race ready" for actions (6d87087).
- The single-file build broke on a top-level await (fixed ee897c3).
- Hosted QR-code grants were lost; /kiosk handed award control to anyone hosted (ee897c3).
- Settings could point a hosted race's photo folder anywhere on the server (fbbaf7d).
- "A real timer just spoke" was per server, not per race (e052e25).
