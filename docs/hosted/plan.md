# Hosted DerbyNext on Google Cloud Run: decisions and build plan (Nov 25–26, 2026)

User's starting points: (1) multiple tenants, (2) an external database (not SQLite), (3) site-admin pages (databases, accepting tenants, per-tenant configuration), (4) much better security.

Branch `hosted` (from modern-ui at a5e13dda). Commit and push on `hosted` as we go (no PRs). modern-ui keeps the local version. Deferred items: `later.md`. Where things stand and how they work: `README.md`.

## Decisions (user, Nov 25)
- Offline: start with CLOUD ONLY (every device talks to Cloud Run; racing needs internet). Then support RACE LOCALLY, CLOUD BEFORE AND AFTER: race day on the local laptop/Pi as today; the cloud holds sign-up, planning, results/certificates; the box downloads the race before and uploads results after. Rejected: browser timer queueing heats offline.
- Tenant = ONE RACE. Accounts live above tenants (an organizer sees all their races).
- Sign-in: PERSONAL ACCOUNTS; the organizer invites volunteers and gives each a role (no shared role passwords when hosted).
- Business: FREE; the site admin (the user) approves each race.
- Children's data: personal data (photos, family details, sign-ups) DELETED 30 DAYS AFTER THE RACE; results stay without photos. Race end = the plan's race date, which the organizer can extend once.
- Addresses: a PATH per race, derbynext.app/<slug> (e.g. /pack153-2026).
- Media: PHOTOS AND REPLAY VIDEOS in Cloud Storage.
- Email: ACCOUNTS ONLY (invites, sign-in links). Families use links and QR codes.
- Database: ONE Postgres (Cloud SQL), every row tagged by race, Postgres ROW-LEVEL SECURITY.
- Site admin: Google sign-in behind CLOUD IAP.
- Limits: DEFAULT CAPS per race (e.g. 200 racers, 2 GB media), raised per race by the site admin; uploads stop at the cap.
- Backups: Cloud SQL daily backups + point-in-time recovery, kept 7 DAYS. Organizer can DOWNLOAD THE RACE (a file the local DerbyNext opens) and EXPORT RESULTS for families (CSV/PDF).
- Import: from the LOCAL DERBYNEXT race file, and a ROSTER CSV. (Not DerbyNet databases.)
- Region: ONE US REGION (e.g. us-west1).

### Step 2 decisions (Nov 25)
- Dialect: NEUTRAL SQL FIRST (PgDb also mirrors several SQLite behaviours; one dialect helper: sqlite_sum() in standings).
- Testing: SCHEMA PER RACE (test only). `npm test` stays on SQLite; `npm run test:pg` runs the same suite on Postgres (add DERBYNEXT_HOSTED=1 for the shared tables).
- File features: SQLITE-ONLY FOR NOW (since replaced by the hosted designs below). Snapshot restore was ported to Postgres so the full replay passes there.
- Types: MIRROR SQLITE (64-bit integers, integer flags, text timestamps). NOCASE columns are CITEXT. Postgres database collation must be C.

### Step 3 decisions (Nov 26 ~00:30)
- Isolation/ids: PER-RACE IDS (shared derby_data tables + security_invoker views; RLS by derby.race_id).
- Shared devices: PAIRING CODE; the device gets only the role it needs, for that race (built on a Devices page).
- Sign-in while building: DEV SIGN-IN NOW (email link printed to the log), REAL LATER (Google client and email provider in step 7).
- Local vs hosted: ONE SWITCH, DERBYNEXT_HOSTED=1 (with DERBYNEXT_POSTGRES); without it everything behaves as today. Tests run both ways.
- Roles per race: OWNER (everything + invites + deleting the race), COORDINATOR (everything but invites/delete), CREW (as Race Crew). Timer/Photo/screens are device roles via pairing.
- New races: REQUEST, THEN BUILD; pending races can be planned; sign-up links and family pages stay off until the site admin approves.
- Build order: DATA FIRST: (a) race_id + RLS; (b) /<slug>/ routing; (c) accounts; (d) invites, roles, devices; (e) requests + approval.

### Step 3c (Nov 26 ~08:05)
- Sign-in links: 15 MINUTES, ONCE. Staying signed in: 30 DAYS WITHOUT A VISIT; "sign out on every device".
- Signed in with no role at a race: the PUBLIC VIEW plus a line saying to ask the organizer.
- Whoever makes a race is its OWNER; ROLE PASSWORDS ARE OFF when hosted (tests: DERBYNEXT_HOSTED_ROLE_PASSWORDS=1).

### Step 3d (Nov 26 ~09:35)
- Invite links: 48 HOURS, ONCE. Accepting: ANY ACCOUNT (not signed in: signs in as the invited email); never lowers a role.
- Paired devices: ONLY THEIR JOB (Display, Timer, Photo station). Pairing lasts UNTIL UNPAIRED OR 30 DAYS UNUSED.
- Also: only Owners invite and change roles; Coordinators see People read-only; a race always keeps an Owner; Owners and Coordinators pair devices.

### Step 3e (Nov 26 ~10:30)
- Request form: ADDRESS, NAME, CLUB, DATE, EXPECTED RACERS, NOTE (and time zone, wrap-up).
- Until approved: FAMILIES + PUBLIC PAGES OFF; only the team and paired devices see the race.
- Approving: SCRIPT + EMAIL (scripts/races.ts), now also /admin. ONE PENDING REQUEST PER ACCOUNT.
- A declined race stays closed to all but its team; races made by scripts and tests are approved.

### Step 3 wrap-up (Nov 26 ~11:30)
- Time zone: REQUEST FORM + PLAN THE RACE. Race Files hosted: "Backups". Timer hosted: BROWSER TIMER OR NONE. Practice derby: hidden until step 5 (now back).

### Step 4 (Nov 26 ~11:50) — `step4-admin.md`
- ADMIN EMAILS (DERBYNEXT_ADMIN_EMAILS) + IAP in front of /admin in step 7. Caps: RACERS + MEDIA (200, 2048 MB). "OPEN AS OWNER" 8 hours, logged. Actions: approve/decline, caps, close/reopen, delete, change address.

### Step 5 (Nov 26 ~12:25) — `step5-media.md`
- ONE STORE, TWO BACKENDS (folder for dev/tests; Cloud Storage). SIGNED URLS (15 min, private bucket). ALL MEDIA COUNT, REFUSE AT THE CAP, usage on Backups with a warning from 90%. PRACTICE DERBY BACK HOSTED with a pretend timer per race.

### Step 6 (Nov 26 ~13:35)
- 30-day data cleanup: DELETE photos, videos, family contacts/codes, and sign-ups 30 days after the race date; KEEP race results (racer names, car numbers, times, standings, awards) and volunteer accounts.
- Race date & extension: SHOW/EDIT Race Date on Plan the Race; an Owner can EXTEND retention ONCE by 30 days (60 days total).
- Warning emails: EMAIL race Owners 7 days before deletion (with a reminder to download the race or use their one-time extension).
- Race download: A `.zip` containing the SQLite database file + photos folder, ready for local DerbyNext to open directly.
- Local race file import: FULL RACE (settings, groups, racers, photos copied into the media store, schedule, results, and awards — replacing current race data).
- Results export for families: BOTH — organizer CSV/PDF export on Backups/Results, and a family download button on the Results page once results are shared.

## Build plan
1. DONE (34669a5f … 95f5a470): async data layer on SQLite.
2. DONE (64a0027 … ef74123): neutral SQL; PgDb + raceDb(); snapshot restore on Postgres.
3. DONE: tenancy — (a) 5606f2d; (b) c239851, 234a249; (c) 6d87087; (d) ee897c3; (e) ba6c23a; wrap-up 7034605.
4. DONE: site-admin pages — d231bcc, 5ae0b05, 59b420b.
5. DONE: media — 2d4f3ea, 79345c6, 4297dbf, fbbaf7d, c1ddd35, e052e25. Checked at e052e25: SQLite 149, schema-per-race 149, hosted 179 pass; page check clean; race day 21/21; build builds.
6. DONE: retention, race download, results export, race import — 4adb845 (30-day retention job, 7-day Owner warning emails, race_date on Plan the Race, one-time 30-day extension on Backups), 2f99345 (race .zip download & .sqlite/.zip import with photos into media store), cdbbb93 (CSV/PDF results export on Export, Results, and Family pages).
7. DONE: deployment readiness — `ResendMailer`, non-destructive `ensureSharedSchema()` migrations, sliding-window rate limits, `DERBYNEXT_REQUIRE_IAP=1`, cross-instance `LISTEN/NOTIFY` in `ChangeFeed`, pg advisory locks in `HostedSimulatedTimers`, `Dockerfile`, `deploy/gcp-deploy.sh`, and `deploy/README.md`.
8. NEXT (later): race locally with the cloud before and after (sync).
Prerequisite throughout: the security fix plan groups 2–4 (see `status.md`).

## How the async data layer works (step 1)
- TypedDb (db/typed-db.ts): abstract; SqliteDb and PgDb (db/pg-db.ts); raceDb(key) picks. all/one/value/run/exec/transaction are async. One SQLite connection is shared by every SqliteDb on it; a transaction holds it across awaits; each method checks "busy" and runs its statement with no await in between.
- Settings (db/settings.ts): a snapshot — `await Settings.load(db)` reads RaceInfo once; getters sync; writers async; other SQL that changes RaceInfo refreshes all snapshots once. Writes by other processes/instances aren't seen — fine because snapshots load per request; long-lived code (timers) reloads each tick.
- getOrCreate(key, make, good): check-and-set in a transaction.
- Classes with database work in constructors have static async load(): Photos, Replay, TimerState, StandingsOracle, ScheduleAdjuster.
- Printing: record lists are async generators; drawing is awaited; hosted, each racer's photos are loaded from the store as it's drawn.
- Replies refuse promises (http/router.ts toJson). scripts/check-async.ts reports missing awaits and promises used as conditions.

## Technical findings
- Cloud Run disks are ephemeral and instances scale out: SQLite can't move as is.
- SQLite vs Postgres differences (all handled): NULL sort order; no implicit order (and ties follow SQLite's scan); SUM of doubles; rowid reuse; sqlite3_changes() after DDL; result column names; booleans vs integers; strict GROUP BY; untyped parameters; '' vs integer columns; text vs integer comparisons; concurrent transactions; a failed statement aborts a Postgres transaction.
- Step 3: views carry no keys; superusers bypass RLS (race connections use derbynext_app); cookie Path only steers browsers — sessions are keyed by race too; mail scanners open links, so sign-in links and invites only show a button; page grants (QR tokens) are kept apart from roles; "now" travels with the race's request context.
- Step 4: a race's caps live with its address lookup (cached 10 s); deleting the races row cascades through every derby_data table; moving a race's address leaves cookie-bound things behind.
- Step 5: the photo code asks "exists / when written" synchronously and often, so hosted media keep an index in Postgres read once per request; the server never processes images; a race's folder settings must stay inside its folder; per-process state (replay queue file, "a real timer spoke last") must be per race or in the database.
- Postgres is ~2–3x slower per request in the replay (round trips).
- The live change feed is per process (grouped by race): needs LISTEN/NOTIFY across instances.
- The track timer can't plug into a hosted server: hosted races use the Browser Timer page (Web Serial) on a paired Timer device.
- Local DerbyNext keeps SQLite; pg is left out of the single-file build. The build is CommonJS.
