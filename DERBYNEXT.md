# DerbyNext

DerbyNext is a fork of [DerbyNet](https://github.com/jeffpiazza/derbynet), the
open-source pinewood derby race manager, rewritten as one TypeScript (Node.js)
application that installs as a single file and runs a race with no internet.
There is no PHP, web server or database server to install.

DerbyNet is MIT-licensed; see `MIT-LICENSE.txt`.

## Running it

`npm start` (or the single-file executable a build makes) keeps its
configuration and races in `~/DerbyNext`, makes a first race the first time it
runs, and serves everything itself on port 8000. Later starts open the same
race, as it was; if its folder is there but its config isn't (a first start
stopped part way, or the config was deleted), it's used again rather than
made afresh. Log in as Race Coordinator
(password "doyourbest") to set it up. Screens around the hall open
`http://<this computer>:8000/kiosk`.

An existing DerbyNet installation's settings are imported once: if the
configuration folder has DerbyNet's `config-database.inc` and
`config-roles.inc`, DerbyNext reads them (as data; nothing is executed) into
its own `derbynext.json`, with passwords hashed. DerbyNet databases from
schema 8 on are used as they are. A race's database file is
`derbynext.sqlite`; one still named `derbynet.sqlite3` is renamed (with its
`-wal`/`-shm` files) when DerbyNext starts, and `derbynext.json` updated.

## Pages

| Address | Page |
| --- | --- |
| `/` | Home: for organizers, a checklist of the six steps (plan, racers, practice, race, awards, share) with the next one lit up and all tools below; for others, the pages their role may open |
| `/login` | Sign in (`?next=` returns to the page that asked) |
| `/plan` | Plan the Race: which club, groups in racing order, lanes, timer, runs, scoring and trophies, with an estimate of racing time |
| `/practice` | Practice derby: pretend racers and the simulated timer; ending it puts the race back exactly as it was |
| `/family-signup` | Families: open or close sign-up (link and QR code), and share results with families after the awards |
| `/signup` | A family's own page (from the sign-up link, or Check-In's Family link for a racer): their racers, car photos, next heat and lane, their own times and places live, and once shared, awards and a certificate |
| `/finish` | Finish Line, for races with no timer: a phone taps each heat's finishing order (QR code on the Race Console) |
| `/setup` | Race Files: which race this is (new, another, a database file), copying settings from another race, backups, clearing out |
| `/settings` | Settings: lanes, scoring, groups, photos, kiosks, the track timer, simulated timer |
| `/racing-groups` | Groups: groups, subgroups and dens, and how racers are grouped |
| `/checkin` | Check-In, with photos, bulk changes and a phone QR code |
| `/mcheckin` | Mobile check-in (a crew sign-in, or the Check-In page's QR token) |
| `/photos` | Racer and car photos |
| `/sample-roster` | Make a sample roster for practice |
| `/import` | Import a roster, awards, results or a snapshot |
| `/coordinator` | Race Console: rounds, heats, timer, replay |
| `/playlist` | Racing Order: the rounds to race, in order |
| `/ondeck`, `/racer-results`, `/standings` | Up Next, Racer Times, Results |
| `/judging`, `/vote` | Judging, and the ballot for voting on design awards |
| `/awards-editor`, `/awards` | Set Up Awards; present them |
| `/kiosk-dashboard`, `/scenes` | Screens: choose what each screen shows; edit scenes |
| `/kiosk` | A display screen; a new one shows four letters to type on Screens to add it |
| `/timer`, `/timer-test` | The browser timer; checking the timer |
| `/replay`, `/camera` | Instant replay, and a phone as its camera |
| `/print`, `/export`, `/history`, `/about` | Printing, Download Results, Race Log, About |

DerbyNet's fake-timer page is replaced by Settings → Simulated Timer.

Race-day mistakes can be undone: checking a racer in (or taking it back),
deleting a racer, discarding a heat's results and rerunning a heat each show a
message with an Undo button for ten seconds. For this DerbyNext adds
`racer.undelete`, `keep=1` on `result.delete` and `keep_racing=1` on
`heat.reinstate`; without them the calls behave as DerbyNet's. Plan and
practice add `plan.save`, `practice.start` and `practice.end`, and keep their
answers in `RaceInfo` keys starting `derbynext-`.

Phones and screens (phase 2): a new screen shows a pairing code, and
`kiosk.pair` names it (Main first, then Screen 2…). Family sign-up keeps
each family's racers in a table of its own, `DerbyNextFamilyRacers`
(made when the first family signs up), keyed by a random family key in a
cookie; `/api/signup` and its calls only ever answer with that family's
racers. Tokens in QR codes are signed for one purpose each (check-in,
finish line, sign-up). The finish-line phone posts places to
`/api/race/results` with the timer's permission. The Photo Gallery
display (`kiosks/gallery.kiosk`) replaces DerbyNet's slideshow.

Racing on autopilot (phase 3): the Race Console's Start Racing calls
`race.autopilot`, which races the current heat and then each group in the
racing order (DerbyNet's playlist, made from the plan's groups if there's
none), scheduling each group when its turn comes. A group whose racers
aren't all checked in waits for the coordinator (`anyway=1` starts it).
On autopilot with times, a timer result far from the usual (or a car that
didn't finish) stops racing and `race.check` keeps it or reruns the heat.
Without autopilot, round endings and timer results follow DerbyNet's rules.
The plan can also make common design awards (`design_awards` on
`plan.save`).

## How it's built

- `apps/server` — the server (Node 22, TypeScript run directly, SQLite through
  `node:sqlite`).
  - `pages/modern*.ts` and `routes/api.ts`, `routes/*-api.ts`: the pages and
    their JSON APIs (`/api/...`). Every page has a plain address (`/checkin`,
    `/coordinator`, `/kiosk`; the list is below); DerbyNet's `.php` page
    addresses are gone.
  - `routes/actions-api.ts`: `POST /api/actions/<action>` (a JSON object, or
    a form: urlencoded, or multipart for files) and `GET
    /api/queries/<query>` run the race's actions and queries (DerbyNet's,
    by DerbyNet's names) and answer `{"ok": true, ...}`, or a 4xx with
    `{"ok": false, "code", "message", ...}`; `snapshot.get` answers with
    the snapshot, a JSON file. Everything is JSON: DerbyNet's XML replies
    (timer messages, snapshots, the timer log) are gone too, and the timer
    software reads JSON (`TimerReply` in `routes/timer-message.ts` lists
    what a timer is told). The pages, the browser timer, replay, the
    photo-stand scripts and the test suite all use these; DerbyNet's
    `action.php` is gone, so DerbyNet's own timer programs, replay apps and
    photo stands can't talk to DerbyNext.
  - `calls/define.ts`: how a call is written. Each says its name, who may
    make it (`permission`), when it can run (`ready`) and its input fields
    (`field.id()`, `field.bool(true)`, `field.oneOf([...])`...); `run()`
    returns the reply or refuses with `refuse(code, message)`.
    `calls/catalog.ts` lists them all and gives the pages their types:
    pages call `act()` and `ask()` (`apps/web/src/calls.ts`), which check
    the name, what's sent and what comes back. The calls themselves live by
    feature in `routes/*.ts`. A few keep their own handlers: `setup.nodata`
    (it opens a race when none is open), `snapshot.get`/`snapshot.put`
    (files) and `timer-message` (the timer's conversation).
    `http/call-adapter.ts` reads a call's form or JSON, opens the race and
    records actions in the race log. Replies carry values as they are: ids
    and counts as numbers, names, settings and formatted times as text.
    `http/derbynet-json.ts` keeps DerbyNet's JSON text for what it stored in
    the database, so DerbyNet's races read the same.
  - `pages/index.ts`: picture and document files (`/photo/...`, `/image/...`,
    `/render-document/...`).
  - `domain/`: the race logic shared by both.
  - `live/`: the change feed (`/_derbynext/changes`, server-sent events) and
    the simulated timer.
  - `printables/`: the ten printable documents, drawn with PDFKit. Helvetica
    and Times are the Liberation fonts embedded from `website/fonts` (same
    widths, so layouts are unchanged, plus accented Latin, Greek, Cyrillic
    and Vietnamese letters); a letter a font lacks prints as its plain letter
    (`printables/fonts.ts`). `node scripts/print-samples.ts <folder>` prints
    every document from a sample race, to look at.
- `apps/web/src` — the current pages' browser code, bundled to
  `website/assets/derbynext.js`; `kiosk/` is the kiosk screen (`/kiosk`).
- `website/` — static files: styles, images, fonts, and the few DerbyNet
  browser scripts still used (replay's frame buffer, barcode and face
  detection, QR codes, the spreadsheet library).
- `apps/server/src/timer/` — the track timer: the 13 timer models
  (`profiles.ts`), the engine that drives one from its profile (`engine.ts`,
  ported from DerbyNet's Java timer software), serial ports without native
  code (`serial.ts`: the device file set up with `stty`; Linux, a Raspberry
  Pi included, and macOS; Windows experimental) and finding the timer
  (`prober.ts`), and the timer's side of its conversation with the race
  (`client.ts`). Two things run it: `live/local-timer.ts`, when Settings →
  Track Timer on This Computer is on, and the browser timer page (`/timer`,
  `apps/web/src/browser-timer.ts`, over Web Serial). DerbyNet's Java timer
  program and its JavaScript timer are gone.
- `timer/testing` — the fake FastTrack timer.

Race Log (`/history`): each call says what it did in plain words when it
succeeds (`log()` in a call's `run`; the timer's events come from
`routes/timer-message.ts`), kept in the DerbyNextEvents table
(`domain/race-events.ts`). DerbyNet's own log (ActionHistory, the raw
requests) is still written so DerbyNet can read the race; for a race that
began in DerbyNet, its earlier history is read from that log
(`domain/derbynet-history.ts`). Passwords never appear in either.

Light and dark: the round button in the header cycles Auto (follow the
device), Light and Dark, and each browser remembers its choice
(`apps/web/src/theme.ts`; the colours are the variables at the top of
`website/css/derbynext.css`). Phone pages follow the device. TV screens
(`/kiosk`) and Instant Replay keep their own dark look.

Photos: the server stores picture files and never processes images; browsers
crop, rotate and scale on a canvas (`apps/web/src/photo-work.ts`,
`website/js/photo-work.js`) and send the results.

What DerbyNet had that DerbyNext doesn't: server-side photo crop and rotate
calls (`photo.crop`, `photo.rotate`; browsers use `photo.edit`), updating
databases older than schema 8, scaling photos on the server (a missing scaled
copy is sent at full size and scaled by the browser), ODBC (Access/GPRM)
databases, installing into Apache or nginx, and some kiosk displays: the
photo slideshow (with `slide.next`, `/slide/` and the slides folders), scale
MPH, and the two columnar Now Racing layouts. A screen still set to one of
those shows Welcome (for the slideshow and scale MPH) or Now Racing instead.

Kiosk screens: the default scenes use one screen, Main (DerbyNet's also set
up Aux1 and Aux2), and Check-In shows Please Check In. Add more screens to a
scene on the Scenes page. The Now Racing board isn't in the menu; screens
get it from Screens or a scene (`/kiosk/now-racing` still works).

## Requirements

- Node.js 22.18 or newer
- PDFKit for printables (`npm install`; the single-file build includes it)
- For a track timer: permission to open its serial port (on Linux, the
  `dialout` group)
- For DerbyNet's test suite: `curl`, `jq`, `xmllint` (for pages)

## Commands

```sh
npm start              # DerbyNext on http://localhost:8000
npm run dev            # the same, with races kept in ./.data
npm test               # unit and integration tests
npm run typecheck      # tsc, strict
npm run lint           # biome
npm run build          # single-file executable in dist/
npm run fake-timer     # DerbyNext with a fake FastTrack timer as its track timer
npm run race-day       # a whole race day through the pages (needs a fresh race)
npm run browser-check  # every page in Chromium, failing on script errors
```

### Racing without a track: the simulated timer

Settings → Simulated Timer makes DerbyNext play the timer itself: it races
each staged heat with made-up times (a range you choose, with cars that
don't finish and ties if you like), starting heats after a pause or with
the Race Console's Start Heat button. It goes through the same timer
conversation as real timer software (`live/simulated-timer.ts` calls
`timerConversation`), so the rest of DerbyNext treats it as a timer; the
top bar, Race Console and Now Racing screens say it's simulated. It can't be
turned on while timer software is talking to the server, and turns itself
off (saying why on the Settings page) if timer software connects. It needs
nothing installed, so it works in the downloaded app. To test the timer
side, use the fake timer below.

### The track timer

Plug the timer into the computer running DerbyNext and switch on Settings →
Track Timer on This Computer. DerbyNext tries each serial port with each
timer model's "who are you?" (or just the port and model chosen there),
then holds the timer conversation in the server (`live/local-timer.ts`):
heats are staged, started and finished as with DerbyNet's timer software,
and if the timer stops answering it says so and looks for it again. Timer
Test shows its options (flags), port and model, and its log. While it's
connected the simulated timer stays off.

When DerbyNext runs somewhere else (hosted, or on a computer away from the
track), plug the timer into a laptop by the track and open `/timer` there in
Chrome or Edge, signed in as the Race Coordinator. Connect a Timer asks
which port; the page then finds the timer the same way and races it with the
same engine. If it loses touch with DerbyNext, racing goes on: results wait
in the page (kept in the browser if it reloads) and are sent when DerbyNext
can be reached again. Use one or the other, not both.

### Racing without a track: the fake timer

`npm run fake-timer` starts DerbyNext with a pretend Micro Wizard FastTrack
Q-series timer (`timer/testing/fake-fasttrack-q.ts`) as its track timer: the
server runs the fake as the timer's "serial port" (`DERBYNEXT_TIMER_COMMAND`,
read only from the environment). Switch on Settings → Track Timer on This
Computer, then race:

```sh
npm run fake-timer                               # http://localhost:8000
npm run fake-timer -- --lanes 6 --dnf-rate 0.05 --tie-rate 0.1
npm run fake-timer -- --start manual --control-port 8099
curl -X POST 'localhost:8099/next?A=3.1&C=dnf'   # the next heat's results
curl -X POST localhost:8099/start                # drop the gate
curl -X POST localhost:8099/unplug               # the timer stops answering
```

Start racing from the Race Console: the fake drops the gate a few seconds
after each heat is staged, reports results in real time, and resets the gate
for the next heat. With `--auto-gate --start remote` it acts as if an
automatic gate release is installed (turn on the
`fasttrack-automatic-gate-release` option on Timer Test) and waits for the
console to start each heat. It logs to `fake-timer.log`; `node
timer/testing/fake-fasttrack-q.ts --help` lists every option.

### DerbyNet races

DerbyNext opens DerbyNet's race databases (schema 8 and later; an older one
needs bringing up to date in DerbyNet first), snapshots and preferences
files. When a race opens, the tables DerbyNet made only when first needed
(screens, the racing order, scenes, camera messages) are made if missing.
A call the race's database can't answer yet says why: no race set up
(`no-race`), a database from an older version to update on Race Files
(`schema`), or values it can't use (`not-ready`). Where DerbyNet skipped a
permission check (`roster.new`, the timer's assign and test actions),
DerbyNext requires race control.

### The replay test

`apps/server/test/replay.test.ts` replays a long recorded session (about
6,200 calls: set-up, rosters, photos, check-in, scheduling, racing with
timer messages, awards, screens, ballots, snapshots and more) and requires
the same replies and the same final database as when it was last recorded
(`apps/server/test/fixtures/replay/`). The session was first recorded from
DerbyNet's own test suite; since November 2026 the expected replies are
DerbyNext's own. After a deliberate change in what DerbyNext replies or
stores, record it again and look over what changed:

```sh
node --disable-warning=ExperimentalWarning apps/server/test/record-replay.ts
```

## Deliberate differences from DerbyNet

DerbyNext answers DerbyNet's calls by DerbyNet's names, but doesn't copy its
mistakes. Among them: every call that changes the race or hands out its data
asks for permission (DerbyNet let anyone download the whole race, start the
racing order or speak for the replay camera); ids are bound as SQL parameters,
never pasted in; names with letters the printing fonts lack print with plain
letters instead of coming out blank; rescheduling while racing carries on from
the current heat; a second photo called `photo` is stored as `photo_1`; the
scene dashboards report the scene in use. Where DerbyNext still matches a
DerbyNet behaviour on purpose (reading its databases, snapshots, preferences
and settings files; the timer models), the code says so in a comment.
