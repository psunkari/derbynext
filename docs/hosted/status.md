# DerbyNext: overall status and decisions (Nov 26, 2026)

DerbyNext is a fork of DerbyNet (github.com/jeffpiazza/derbynet, MIT), at github.com/psunkari/derbynext-private (private). Goal: one TypeScript codebase, single-file install, races run with no internet; plus a hosted version.

## Branches
- `modern-ui`: the local version. a5e13dda "Phones at the race" (before it: family codes, QR encoder, the print redesign — waiting on the user's print-samples PDFs — and security fix plan group 1). npm test 139/0, race day 21/21, browser check all ok then.
- `hosted`: the hosted version (this folder). Steps 1–7 and Security fix plan groups 1–4 + Phase 2 hardening done (see `README.md`, `plan.md`, `deploy/README.md`). Next: GCP deploy, Step 8 (sync).

## Workflow (user)
Commit directly on the working branch; no feature branches or PRs. Never rewrite history or force-push. Commit trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` / `Claude-Session: <the session's URL>`.

## Security fix plan (user's fix_plan.pdf, Nov 25, against b495ada)
Confirmed: 0.1, 0.2, 0.5, 0.6 (token salt 2 chars, 6-hex md5 — now 32-byte salt + HMAC-SHA256 + timingSafeEqual). Cookies already HttpOnly; SameSite=Lax.
Groups: 1 = 0.1, 0.2, 0.4, 0.5 (DONE). 2 = 0.3, 0.6, 0.7 (DONE). 3–4 = 1.1–1.9 + Phase 2 hardening (DONE: SVG content-sniffing rejection, CSV formula escaping, proxy-gated X-Forwarded-For, SQLite WAL checkpoint before snapshots/backups).
Answers to the plan's open decisions: refuse SVG uploads; kiosk pairing later (hosted now pairs displays); invalidating check-in links is fine.
Deviations in group 1: names allow spaces/apostrophes/accents; /photo/info removed; printing uses AssignRacerImage|SetUp.

## "Phones at the race" (decided Nov 25, a5e13dda)
Setting `derbynext-public-phones` (domain/phones.ts): "Everyone's phones" / "Only our own devices" (DEFAULT). With only our own devices: sign-up, family pages, family links, shared results, family codes and phone voting are off; volunteers' phones (Mobile Check-In, finish line, judging) work either way.

## Other decisions
- Fork first; offer upstream to Jeff Piazza once the pages are ported.
- Node SEA single binary; SQLite for the local version and the box; Postgres for hosted through the same TypedDb interface.
- Any club via one set-up question; one print template per document, club colour as the difference. Printing fonts: Barlow Condensed + Inter.
- Parents see only their own entries; family results appear only after the organizer shares them.
- Printed cards never carry the server's address unless config-url fixes it; family codes instead.
- End state: idiomatic TypeScript Node app; every call that changes the race or hands out its data asks for permission.
- Replay test (apps/server/test/replay.test.ts, fixtures/replay/): after a deliberate behaviour change, re-record and review the diffs.
- Phases 1–3 of the "easiest derby software" proposal are built; none has had its volunteer test yet. Phase 4 (plug-in box) not started.

## Possible next steps
1. Hosted step 6 (retention, race download, exports, imports) — quiz the user first.
2. Security fix plan group 2, then groups 3–4 and Phase 2 (before hosting goes live).
3. The user's print-samples PDFs (print redesign).
4. DerbyNet cleanup: retire jQuery/legacy scripts and DerbyNet standings HTML; a one-time "Import from DerbyNet".
5. Volunteer test of phases 1–3; Phase 4 plug-in box; real hardware test.
