# Hosted DerbyNext: handoff (start here)

Written Nov 26, 2026 ~13:30 PT, when work moved to another account. This
folder holds everything needed to carry on from the `hosted` branch alone
(it mirrors the claude.ai project docs "Pinewood Derby").

Files here:
- `README.md` — this: where things are, what's next, how to work, how things work.
- `plan.md` — the hosted version's decisions (every quiz) and build plan.
- `step4-admin.md` — step 4 (site-admin pages): decisions and design.
- `step5-media.md` — step 5 (media store, signed links, media cap, hosted practice): decisions and design.
- `later.md` — the checklist of things deferred to later steps.
- `status.md` — DerbyNext's overall status and decisions (local version too).

## Where things are
- Repo: github.com/psunkari/derbynext-private (private). Branch `hosted`: the hosted (Google Cloud Run) version, built on `modern-ui` (the local version, a5e13dda; unchanged by the hosted work).
- Steps 1–7 and Security fix plan group 2 are DONE.
  - Step 3 commits: (a) 5606f2d, (b) c239851 234a249, (c) 6d87087, (d) ee897c3, (e) ba6c23a, wrap-up 7034605. Step 4: d231bcc, 5ae0b05, 59b420b. Step 5: 2d4f3ea, 79345c6, 4297dbf, fbbaf7d, c1ddd35, e052e25. Step 6: 4adb845 (retention, race date, extension), 2f99345 (race .zip download & import), cdbbb93 (CSV/PDF results export). Security Group 2: b9e8a1f.

## NEXT
Run `deploy/gcp-deploy.sh` (see `deploy/README.md`) to provision and deploy to Google Cloud Run (`us-west1`), then Security fix plan groups 3–4 and Step 8 (cloud/local sync).

## The user's standing instructions
- Don't rewrite history; never force-push.
- Save progress as you go: commit and push after each feature or stage (WIP commits are fine on `hosted`), and keep these docs current ("Keep saving progress as you take actions"; "Save work").
- Commit directly on the working branch; no feature branches or PRs unless asked.
- Commit messages end with:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: <the session's URL>`
- Ask about ambiguities; quiz with multiple-choice questions when planning a step.
- Keep the docs up to date (decisions, status); deferred items go in `later.md`. (If the claude.ai project "Pinewood Derby" is available, keep it in step too: claude/session-handoff.md, hosted-version.md, hosted-later.md, step4-admin.md, step5-media.md, derbynext-status.md.)
- Plain, short user-facing wording; explain in everyday terms.

## Working in the workspace
1. `npm ci`. Postgres 16 is in the workspace image. Start it (again after every reply — background processes are cleared):
   `mkdir -p /tmp/pg && chown postgres /tmp/pg; [ -d /tmp/pg/data ] || su postgres -c "/usr/lib/postgresql/16/bin/initdb -D /tmp/pg/data -A trust -U postgres"; su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /tmp/pg/data -o '-p 5433 -k /tmp/pg' -l /tmp/pg/log start"` (collation C.UTF-8; keep C). pg_ctl must run as postgres (su), not root.
2. URL: `DERBYNEXT_POSTGRES="postgres://postgres@localhost:5433/postgres?host=/tmp/pg"`. Hosted mode: add `DERBYNEXT_HOSTED=1`; the first time after changing shared table statements or LAYOUT (or on a fresh database), also `DERBYNEXT_PG_REBUILD=1`. Env vars don't carry between tool calls: set them in the same command.
3. Debug: `DERBYNEXT_PG_DEBUG=1` prints `PG-FAIL <error> :: <sql>`; `DERBYNEXT_PG_UNORDERED=1` prints multi-row reads with no ORDER BY.
4. Full suites take ~7–10 min each: run in the background and poll. NEVER edit source files while a suite runs (a mid-run edit once broke tests). The SQLite suite can run alongside a Postgres one.
5. Checks before committing:
   - `npx tsc -p . --noEmit && echo TSC-OK` (don't pipe it through head: that hides a failing exit).
   - `TYPESCRIPT=$PWD/node_modules/typescript node scripts/check-async.ts` (promises not awaited, or used as conditions).
   - `node --disable-warning=ExperimentalWarning scripts/generate.ts` after any apps/web change (tests use the bundle).
   - `npm run build` (single-file binary in dist/; CommonJS: no top-level await in main.ts).
   - Tests: `npm test` (SQLite); `npm run test:pg` with DERBYNEXT_POSTGRES (schema per race); the same with DERBYNEXT_HOSTED=1. Browser tools: `CHROME=/opt/pw-browsers/chromium-1243/chrome-linux64/chrome PLAYWRIGHT_CORE=$PWD/node_modules/playwright-core/index.mjs`.
   - Replay test (apps/server/test/replay.test.ts): after a deliberate behaviour change, re-record with `node --disable-warning=ExperimentalWarning apps/server/test/record-replay.ts` (on SQLite) and review every changed reply. Last re-recorded in c239851. Hosted, the replay race has a 5000-racer cap, keeps its media folder inside the race folder, and follows photo redirects to signed links.
   - Race-day walkthrough (local): `HOME=/tmp/rd PORT=8500 DERBYNEXT_TIMEZONE=UTC node scripts/fake-timer.ts --start-delay 1 --reset-delay 1 --dnf-rate 0.1 &` then `node scripts/race-day.mjs http://localhost:8500 /tmp/rd-shots` — expect 21/21.
   - Page check: start `HOME=/tmp/home1 PORT=8061 node apps/server/src/main.ts`, then `node scripts/browser-check.ts http://127.0.0.1:8061/` — expect no problems. Hosted: make a race with `scripts/hosted-race.ts`, run the server with the hosted env (+ `DERBYNEXT_HOSTED_ROLE_PASSWORDS=1` to sign in with role passwords), check `http://127.0.0.1:8061/<slug>/`.
   - Biome lint has one pre-existing error (printables/documents/schedule.ts:112), not ours.
6. Dev hosted server: `DERBYNEXT_HOSTED=1 DERBYNEXT_POSTGRES=… DERBYNEXT_ADMIN_EMAILS=you@example.com node apps/server/src/main.ts`; sign in at /account (the link is in the server log: "EMAIL to …"); ask for a race at /account/new-race; approve it at /admin (or `node scripts/races.ts approve <slug>`). Or make an approved race directly: `node scripts/hosted-race.ts <slug> [folder] --owner you@example.com`.

## How the hosted version works

### Shared tables (step 3a)
- `derby_data.<table>`: race_id first (DEFAULT current_setting('derby.race_id')), keys/unique/indexes led by race_id, RLS enabled+forced (policy race_id = derby.race_id). `derby.<table>`: security_invoker view without race_id; DerbyNext's SQL runs against these (search_path=derby,public). Built by ensureSharedSchema() (db/shared-schema.ts) from raceTableStatements() via a scratch schema read back from the catalog, plus the server's own tables: races, accounts, sign_in_links, account_sessions, race_roles, invites, devices, device_pairings, admin_log, admin_grants, media, sessions, id_counters. `derby_data.meta` holds a hash of the statements and the LAYOUT string (now v8): a mismatch is an error unless DERBYNEXT_PG_REBUILD=1 (drops and rebuilds, losing everything).
- Ids: `derby_data.next_id(table, col)` as the column default, with `derby_data.id_counters` per race; PgDb deletes the table's counter row before each INSERT, so ids are max+1 per race like SQLite.
- Races: `derby_data.races` (race_id, slug, path_key, created, status pending|approved|declined|closed DEFAULT approved, name, club, race_date DATE, expected_racers, note, requested_by, decided, decision_note, time_zone ('' = the server's), max_racers 200, max_media_mb 2048). db/race-db.ts: createHostedRace(slug, {settings, request?, fromFile?, folder?, empty?, alias?}), raceForSlug(slug) → {id, status, timeZone, maxRacers, maxMediaMb} cached 10 s, raceIdForSlug, forgetSlug, forgetRace (also drops the pool entry), setRaceTimeZone, raceDb('race:<slug>'). Race pools: `-c search_path=derby,public -c derby.race_id=<id> -c role=derbynext_app`, idle 10 s. derbynext_app can't read the server's own tables; those go through serverPool() (name the race yourself there).
- Shared mode: DROP TABLE X → the race's rows deleted (not counted by changes()); CREATE TABLE/INDEX/SCHEMA, ALTER TABLE, DROP INDEX → nothing; tableExists → derby_data.race_tables; transactions locked per race_id; location() = race:<id>. Views carry no keys: GROUP BY must list every selected column. Needs Postgres 15+.

### How PgDb mirrors SQLite
:name/? → $n; backticks dropped; LIKE → ILIKE; aliases keep their case (only words after AS); CREATE TABLE types mirrored (INTEGER → BIGINT, INTEGER PRIMARY KEY → identity, VARCHAR/DATETIME/TIMESTAMP → TEXT, NOCASE → CITEXT, DOUBLE → DOUBLE PRECISION); new rows numbered max(id)+1; run().changes like sqlite3_changes(); ORDER BY items get NULLS FIRST/LAST like SQLite; booleans → 1/0, int8/numeric → numbers; transactions per race serialized with pg_advisory_xact_lock; sqlite_sum() = SQLite's compensated SUM.
Neutral-SQL rules for new SQL: no bare flags as booleans (compare to 0); no SUM over a condition (use CASE); full GROUP BY lists, no bare columns; no DISTINCT with ORDER BY expressions; CAST untyped parameters used in arithmetic, and text/integer comparisons; never compare an integer column with ''; JOIN ON instead of ambiguous USING; explicit ORDER BY with tie-breaks wherever order reaches a reply or assigns ids, matching SQLite's scan order; RaceInfo reads ORDER BY raceinfoid; "now" from sqlDateTime(); new ids via RETURNING; table checks via db.tableExists(). Tests: seed with neutral SQL through race.db()/schemaDb(); URLs relative to the test's baseUrl. Never use a promise as a condition.

### Addressing races (step 3b)
- server.ts hostedDispatch: /<slug>/rest → req.url = rest, handled inside withRace({slug, id, status, timeZone, maxRacers, maxMediaMb, folder}) (http/race-context.ts: currentRace(), basePath(), racePath(), validTimeZone(), timeZoneNames()); /<slug> → 301 /<slug>/; outside a race: shared static files, the health check, /_derbynext/media/ (folder-store signed links), /account, /admin, a front page; everything else 404. Stray Refusals from inside routes answer as JSON refusals.
- AppContext.environment() → forRequest(): connection 'race:<slug>', homedir <default database dir>/hosted/<slug>, timezone = the race's. raceKey(connection) replaces sqlitePath() where the result goes to raceDb().
- "Now": sqlDateTime(when?, timeZone = currentRace()?.timeZone). Code formatting times for a race passes currentRace()?.timeZone.
- URLs: race URLs in the web app and server templates are relative; pages have <base href="${basePath()}">; server-made links/redirects use racePath(); shared files (/js /css /img /assets /fonts), /account and /admin stay absolute. Never write a race URL starting with "/".
- Cookies: the race session cookie Path=basePath(); sessions are keyed `<slug>:<id>`.
- Change feed: browsers grouped by race; publish reaches only the publishing request's race.
- Hosted: setup.nodata sets up the current race, never writes config. The server's own timers don't start; live/hosted-timers.ts runs a simulated timer per race that has one on.
- Hosted page differences (currentRace() tells): Plan the Race (`hosted: {timeZone, timeZones}` in /api/plan; no 'this-computer' timer; plan.save takes time_zone); /setup is "Backups" (api/setup-details `hosted`, `media`); Settings hides the local timer card and refuses photo/video folders outside the race's folder; nav adds People and Devices; banners for pending/declined/closed races and a helping site admin.

### Accounts (step 3c)
- accounts/accounts.ts (Accounts: findOrCreate, sign-in links, googleSignIn, sessions, roles, invites, members, setRole/removeRole; LogMailer), accounts/google.ts (OIDC; DERBYNEXT_GOOGLE_*), accounts/race-access.ts (hostedAccounts()/hostedDevices(), accessAtRace(req) → {raceId, account, role, device, helping?}, runsRace, LOCAL_ROLE owner/coordinator → RaceCoordinator, crew → RaceCrew; DEVICE_JOB; rolePasswordsHosted()).
- http/account-routes.ts: /account, /account/link, /account/signin, /account/google(+/callback), /account/signout(-all), /account/invite, /account/new-race. Cookie `derbynext_account` (Path=/, HttpOnly, SameSite=Lax, 30 days, Secure with an https DERBYNEXT_PUBLIC_URL). siteOrigin(): DERBYNEXT_PUBLIC_URL or Host.
- AppContext.#hosted: permissions at a hosted race = anyone's | page grants (session.granted: QR tokens) | the account role's | the paired device's job.
- Role passwords are refused hosted (code 'hosted') unless DERBYNEXT_HOSTED_ROLE_PASSWORDS=1 (test harnesses set it; account/people/request/admin/media tests turn it off).
- Sessions: SessionStore (SQLite) / PgSessionStore (hosted); sessionStoreFor(path) is synchronous.

### Invites, roles, devices (step 3d)
- pages/hosted-race-pages.ts: people (+invite/role/remove/revoke, Owners only), devices (+pair/unpair, Owners and Coordinators), pair and pair/status (on the device), help/end.
- Invites 48 h, once, any account; never lower a role; a race always keeps an Owner.
- Devices (accounts/devices.ts): 6-character codes (no look-alikes) for 10 minutes; cookie `derbynext_device` Path=/<slug>/; 30 days idle. Jobs: display → PresentAwards (kiosk), timer → TimerMessage (Browser Timer), photo → PhotoUpload (Mobile Check-In).
- Kiosks hosted: only paired displays (or people who may present awards) register as screens; /kiosk grants nothing hosted.

### Race requests (step 3e)
- accounts/race-requests.ts: one pending request per account; the race is made pending with the asker as Owner; the site admin is emailed (DERBYNEXT_ADMIN_EMAIL; logs "RACE REQUEST" without it).
- Gate (hostedDispatch): a race not approved serves only its team (roles, a helping site admin) and paired devices; always allowed: /pair, /pair/status, /login.

### Site admin (step 4) and media (step 5)
See `step4-admin.md` and `step5-media.md`. Rule: race media (photos, videos, practice's saved race) go through media/race-files.ts raceFiles() — never fs directly.

### Tests (hosted)
test/accounts, people-devices, race-requests, hosted-pages, site-admin, hosted-media, media-store (+ gcs-stand-in.ts), hosted-races, shared-races, replay.
