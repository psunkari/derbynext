# DerbyNext

A pinewood derby race manager: check-in, photos, scheduling, timer, results,
awards and kiosk screens, in one Node.js application with no PHP, web server
or database server to install. It's a fork of
[DerbyNet](https://derbynet.org) and opens DerbyNet's race databases. It runs
the track timer itself, from the server or from a browser.

<img src="website/img/derbynext-300.png" alt="DerbyNext logo" width="150" height="150">

# Developing locally

You need Node.js 22.18 or newer.

```sh
npm install
npm start          # http://localhost:8000; log in as Race Coordinator ("doyourbest")
npm test           # tests
npm run typecheck && npm run lint
```

Races and settings are kept in `~/DerbyNext`. To race without a track, turn on
Settings → Simulated Timer, or run `npm run fake-timer` in a second terminal.

See [DERBYNEXT.md](DERBYNEXT.md) for how the code is laid out, the timer
testing tools, and running DerbyNet's test suite.
