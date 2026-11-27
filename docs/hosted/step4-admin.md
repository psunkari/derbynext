# Hosted step 4: site-admin pages (Nov 26, 2026) — DONE

Commits: d231bcc (caps, closed, tables), 5ae0b05 (admin pages, helping as Owner), 59b420b (snapshot cap, replay cap).

## Decisions (user quiz, Nov 26 ~11:50)
- Entry: ADMIN EMAILS + IAP LATER. /admin for signed-in accounts listed in DERBYNEXT_ADMIN_EMAILS; in step 7 Cloud IAP also goes in front of /admin (both must pass).
- Caps: RACERS + MEDIA. Racer cap enforced; media cap enforced since step 5. Defaults: 200 racers, 2048 MB; changed per race by the admin.
- Helping: YES, AS OWNER, LOGGED. "Open as Owner" gives full access at that race for 8 hours, with a banner on every page and an entry in an admin log the race's Owners see.
- Admin actions besides approve/decline: CHANGE CAPS, CLOSE AN APPROVED RACE (team-only, reversible), DELETE A RACE (type its address), CHANGE ITS ADDRESS.

## How it works
- Tables: races gains max_racers (200), max_media_mb (2048), status 'closed'; admin_log (race_id ON DELETE SET NULL, slug, admin_email, action, detail, at); admin_grants (race_id, account_id, granted, expires). derbynext_app can't read either.
- Racer cap: RaceContext.maxRacers (from raceForSlug, cached 10 s; forgetSlug/forgetRace clear it). checkRacerCap(db) in domain/racers.ts, called by insertNewRacer (every way of adding a racer) and before recording racer.add in api.ts: Refusal 'racer-cap' (409). server.ts answers a Refusal thrown deep inside a route as a JSON refusal; family sign-up shows the message. snapshot.put refuses a snapshot with more racers than the cap.
- accounts/site-admin.ts: siteAdminEmails()/isSiteAdmin(account); SiteAdmin(accounts, folder): races(status?) (pending first; racer counts, Owners, media bytes), race(slug), decide (declined → approved allowed), setOpen (approved ↔ closed), setCaps (racers 1–5000, media 1–1,000,000 MB), rename (slug + path_key; moves the race folder and rewrites RaceInfo values under it; deletes its sessions and paired devices), remove (confirm = slug; deletes the races row — every derby_data table cascades — its sessions, its folder, its media in the store), help/endHelp (admin_grants, 8 h), log/logEntries. helpingAt(account, raceId).
- http/admin-routes.ts (routed by hostedDispatch after /account): GET /admin[?status=], GET /admin/race/<slug>, POST /admin/race/<slug>/decide|open|caps|address|delete|help, GET /admin/log. Not signed in → /account?next; not an admin → 403. Changes 303 back with ?msg= or ?err=<refusal>.
- Helping: accessAtRace gives role 'owner' and helping: true for an unexpired admin_grants row (also past a pending/closed race's gate). Shell banner "Site admin, helping as Owner" with "Done helping" (POST <slug>/help/end). The People page shows Owners "Site admin activity".
- scripts/races.ts still works (list/approve/decline) as a fallback; it doesn't write the admin log.
- Tests: test/site-admin.test.ts, test/hosted-pages.test.ts (caps). The replay harness gives its hosted race a 5000-racer cap.

## Notes
- Rename leaves paired devices and sessions behind; printed QR codes with the old address stop working.
- Delete keeps the admin_log entry (race_id null, slug kept).
- Admin pages are plain server-drawn HTML; restyle with the other hosted pages.
