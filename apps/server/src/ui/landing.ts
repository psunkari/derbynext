// Public marketing home page for hosted DerbyNext (derbynext.org /).
// Combines volunteer-focused Pinewood Derby storytelling, timeline, timer
// compatibility, and Derby Chair FAQ with a high-contrast dark trackside hero
// and interactive 4-lane sample heat simulator.

const THEME_INIT_SCRIPT = `<script>(function () {
  var pref = 'auto';
  try { pref = localStorage.getItem('dn-theme') || 'auto'; } catch (e) {}
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
})();</script>`;

const LANDING_SCRIPT = `<script>(function () {
  var btn = document.getElementById('dn-theme-btn');
  var root = document.documentElement;
  var labels = {
    auto: { icon: '\\u25d0', text: 'Auto: follows this device' },
    light: { icon: '\\u2600', text: 'Light' },
    dark: { icon: '\\u263e', text: 'Dark' }
  };
  var media = window.matchMedia && matchMedia('(prefers-color-scheme: dark)');
  var pref = 'auto';
  try { var saved = localStorage.getItem('dn-theme'); if (saved === 'light' || saved === 'dark') pref = saved; } catch (e) {}
  function applyTheme() {
    var dark = pref === 'dark' || (pref === 'auto' && Boolean(media && media.matches));
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    if (btn) {
      btn.textContent = labels[pref].icon;
      btn.title = 'Theme: ' + labels[pref].text + '. Click to change.';
      btn.setAttribute('aria-label', 'Theme: ' + labels[pref].text);
    }
  }
  if (btn) {
    btn.addEventListener('click', function () {
      pref = pref === 'auto' ? 'light' : pref === 'light' ? 'dark' : 'auto';
      try { if (pref === 'auto') localStorage.removeItem('dn-theme'); else localStorage.setItem('dn-theme', pref); } catch (e) {}
      applyTheme();
    });
  }
  if (media && media.addEventListener) media.addEventListener('change', function () { if (pref === 'auto') applyTheme(); });
  applyTheme();

  var racers = [
    { lane: 1, color: '#3b82f6', name: 'Maya Chen', car: 'Silver Comet #104' },
    { lane: 2, color: '#ef4444', name: 'Leo Patel', car: 'Red Lightning #112' },
    { lane: 3, color: '#f59e0b', name: 'Noah Brooks', car: 'Golden Wedge #108' },
    { lane: 4, color: '#22c55e', name: 'Sam Rivera', car: 'Pine Express #119' }
  ];
  var heatNum = 4;
  var running = false;
  var lanesEl = document.getElementById('dnl-lanes');
  var statusEl = document.getElementById('dnl-heat-status');
  var labelEl = document.getElementById('dnl-heat-label');

  function renderLanes(times, isRunning) {
    if (!lanesEl) return;
    var sorted = times.slice().sort(function (a, b) { return a - b; });
    var minT = Math.min.apply(null, times);
    var maxT = Math.max.apply(null, times);
    lanesEl.textContent = '';
    for (var i = 0; i < racers.length; i++) {
      var r = racers[i];
      var t = times[i];
      var place = sorted.indexOf(t) + 1;
      var placeLabel = place === 1 ? '1ST' : place === 2 ? '2ND' : place === 3 ? '3RD' : '4TH';
      var pct = isRunning ? 16 : Math.round(100 - ((t - minT) / Math.max(0.18, (maxT - minT) + 0.04)) * 28);

      var row = document.createElement('div');
      row.className = 'dnl-lane-row';

      var top = document.createElement('div');
      top.className = 'dnl-lane-top';

      var left = document.createElement('div');
      left.className = 'dnl-lane-racer';

      var badge = document.createElement('span');
      badge.className = 'dnl-lane-badge';
      badge.style.background = r.color;
      badge.textContent = String(r.lane);

      var name = document.createElement('span');
      name.className = 'dnl-lane-name';
      name.textContent = r.name;

      var car = document.createElement('span');
      car.className = 'dnl-lane-car';
      car.textContent = r.car;

      left.appendChild(badge);
      left.appendChild(name);
      left.appendChild(car);

      var right = document.createElement('div');
      right.className = 'dnl-lane-readout';

      var timeSpan = document.createElement('span');
      timeSpan.className = 'dnl-lane-time dnl-mono' + (!isRunning && place === 1 ? ' winner' : '');
      timeSpan.textContent = isRunning ? '---' : t.toFixed(3) + 's';

      var placeSpan = document.createElement('span');
      placeSpan.className = 'dnl-lane-place dnl-mono' + (!isRunning && place === 1 ? ' winner' : '');
      placeSpan.textContent = isRunning ? '...' : placeLabel;

      right.appendChild(timeSpan);
      right.appendChild(placeSpan);
      top.appendChild(left);
      top.appendChild(right);

      var track = document.createElement('div');
      track.className = 'dnl-bar-track';
      var fill = document.createElement('div');
      fill.className = 'dnl-bar-fill';
      fill.style.width = pct + '%';
      fill.style.background = r.color;
      track.appendChild(fill);

      row.appendChild(top);
      row.appendChild(track);
      lanesEl.appendChild(row);
    }
  }

  function runSampleHeat() {
    if (running) return;
    running = true;
    heatNum = heatNum >= 12 ? 1 : heatNum + 1;
    if (labelEl) labelEl.textContent = 'Grand Finals \\u00b7 Heat ' + heatNum + ' (FastTrack 4-Lane)';
    if (statusEl) {
      statusEl.textContent = 'RACING...';
      statusEl.className = 'dnl-status-pill dnl-mono dnl-status-racing';
    }
    renderLanes([0, 0, 0, 0], true);
    setTimeout(function () {
      var times = racers.map(function () { return +(2.94 + Math.random() * 0.21).toFixed(3); });
      if (statusEl) {
        statusEl.textContent = 'FINISHED';
        statusEl.className = 'dnl-status-pill dnl-mono dnl-status-finished';
      }
      renderLanes(times, false);
      running = false;
    }, 650);
  }

  renderLanes([2.984, 3.019, 3.061, 3.108], false);
  var btn1 = document.getElementById('dnl-run-heat');
  var btn2 = document.getElementById('dnl-rerun-heat');
  if (btn1) btn1.addEventListener('click', runSampleHeat);
  if (btn2) btn2.addEventListener('click', runSampleHeat);
})();</script>`;

export function renderLandingPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>DerbyNext — Pinewood Derby Race Manager</title>
<meta name="description" content="Open-source Pinewood Derby software that volunteers actually enjoy using. Prep online or run 100% offline with phone check-in, live TV screens, awards, and USB track timers."/>
<meta property="og:title" content="DerbyNext — Pinewood Derby Race Manager"/>
<meta property="og:description" content="Run your Pinewood Derby from any laptop, phone, and TV—online ahead of race day or offline at the track."/>
<meta property="og:type" content="website"/>
<link rel="icon" href="/favicon.ico" sizes="any"/>
<link rel="icon" href="/img/derbynext-logo.svg" type="image/svg+xml"/>
<link rel="apple-touch-icon" href="/img/apple-touch-icon.png"/>
<link rel="stylesheet" type="text/css" href="/css/landing.css"/>
${THEME_INIT_SCRIPT}
</head>
<body class="dnl-body">

<div class="dnl-hero-band">
  <header class="dnl-header">
    <div class="dnl-container dnl-header-inner">
      <a href="/" class="dnl-brand">
        <img src="/img/derbynext-logo.svg" alt="" width="32" height="32"/>
        <span class="dnl-brand-name">DerbyNext</span>
      </a>
      <nav class="dnl-nav" aria-label="Primary">
        <a href="#why-switch" class="dnl-nav-link">Why DerbyNext</a>
        <a href="#how-it-works" class="dnl-nav-link">How Race Day Works</a>
        <a href="#timers" class="dnl-nav-link">Track Timers</a>
        <a href="#faq" class="dnl-nav-link">FAQ</a>
      </nav>
      <div class="dnl-nav-actions">
        <button id="dn-theme-btn" class="dnl-theme-toggle" type="button" aria-label="Light or dark"></button>
        <a href="/account" class="dnl-btn dnl-btn-primary dnl-btn-sm">Organizer Sign In</a>
      </div>
    </div>
  </header>

  <section class="dnl-container dnl-hero">
    <div>
      <p class="dnl-eyebrow">Built for Cub Scout Packs, Awana Clubs &amp; Community Derbies</p>
      <h1>Pinewood Derby software that volunteers actually enjoy using.</h1>
      <p class="dnl-hero-lead">
        No Windows-only installs, no juggling spreadsheets at check-in, and no scrambling when the gym Wi-Fi drops. Prep online with your committee, then run race day from any laptop, phone, and TV.
      </p>
      <div class="dnl-hero-cta">
        <a href="/account" class="dnl-btn dnl-btn-primary">Start a Race Online</a>
        <a href="#how-it-works" class="dnl-btn dnl-btn-ghost-dark">See How Race Day Works</a>
      </div>
      <div class="dnl-hero-meta">
        <span><strong>Free &amp; Open Source</strong> (MIT)</span>
        <span>Tested on <strong>Micro Wizard FastTrack</strong> (+ 11 untested profiles)</span>
        <span>Runs <strong>Online or Offline</strong></span>
      </div>
    </div>

    <div class="dnl-telemetry" aria-label="Interactive sample heat timing preview">
      <div class="dnl-telemetry-head">
        <div>
          <div class="dnl-telemetry-kicker">Live Track Telemetry</div>
          <div id="dnl-heat-label" class="dnl-telemetry-title">Grand Finals &middot; Heat 4 (FastTrack 4-Lane)</div>
        </div>
        <span id="dnl-heat-status" class="dnl-status-pill dnl-mono dnl-status-finished">FINISHED</span>
      </div>
      <div id="dnl-lanes" class="dnl-lanes"></div>
      <div class="dnl-telemetry-foot">
        <span>Web Serial &amp; Local USB &bull; 0.001s precision</span>
        <button id="dnl-rerun-heat" type="button" class="dnl-rerun-btn">Run sample heat &#9654;</button>
      </div>
    </div>
  </section>
</div>

<main>
  <section id="why-switch" class="dnl-section">
    <div class="dnl-container">
      <div class="dnl-section-head">
        <p class="dnl-kicker">Why Packs Switch</p>
        <h2>Built for real volunteers, not just one track laptop.</h2>
        <p>Keep every part of your derby in sync—from pre-registration and car photos to live heats, judging, and printable certificates.</p>
      </div>
      <div class="dnl-grid-3">
        <article class="dnl-card">
          <div class="dnl-card-label">Instead of one track laptop</div>
          <h3>Everyone pitches in from their phone</h3>
          <p>Hand check-in volunteers a QR code to inspect cars and snap photos. Hand judges a ballot link. Put live heats on every projector and parent phone—no apps to install.</p>
        </article>
        <article class="dnl-card">
          <div class="dnl-card-label">Instead of race-day surprises</div>
          <h3>Rehearse the whole derby first</h3>
          <p>Run a 10-minute Practice Derby with pretend scouts and the built-in simulated timer—then reset cleanly to zero before real check-in opens.</p>
        </article>
        <article class="dnl-card">
          <div class="dnl-card-label">Instead of locked formats</div>
          <h3>Keep your pack's history in one .zip</h3>
          <p>Download a complete <code class="dnl-code">.zip</code> backup anytime, run 100% offline on Mac, Windows, or Linux, and copy last year's dens &amp; awards straight into next year's race.</p>
        </article>
      </div>
    </div>
  </section>

  <section id="how-it-works" class="dnl-section dnl-section-alt">
    <div class="dnl-container">
      <div class="dnl-section-head">
        <p class="dnl-kicker">Race-Day Flow</p>
        <h2>How your derby unfolds</h2>
        <p>Designed around the real rhythm of a pack Pinewood Derby—from first announcement to final trophy.</p>
      </div>
      <div class="dnl-timeline">
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">2 Weeks Before</div>
            <h3 class="dnl-step-title">Plan &amp; Family Sign-Up</h3>
          </div>
          <p class="dnl-step-desc">
            Set up Lions through Arrows of Light (or any custom groups), pick your lane count and scoring method, and send families a private link or QR code to register their cars and upload photos ahead of time—or import your roster from a spreadsheet.
          </p>
        </article>
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">Race Morning</div>
            <h3 class="dnl-step-title">Fast Check-In &amp; Pit Photos</h3>
          </div>
          <p class="dnl-step-desc">
            Weigh cars, print barcode car tags, and check scouts in from multiple volunteer phones simultaneously. Racer and car photos immediately appear on the Welcome and Now Racing displays.
          </p>
        </article>
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">Heat After Heat</div>
            <h3 class="dnl-step-title">Fair Lanes, Live Screens &amp; Replay</h3>
          </div>
          <p class="dnl-step-desc">
            Balanced lane-rotation schedules ensure every car races every lane fairly. Plug in your USB timer (or tap finishes on a phone if you don't have one). Autopilot advances heats, pairs any TV or projector in the room with a short code, and updates each family's personal phone page live.
          </p>
        </article>
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">Awards Ceremony</div>
            <h3 class="dnl-step-title">Drumroll Reveals &amp; Certificates</h3>
          </div>
          <p class="dnl-step-desc">
            Present automatic speed trophies and judged design awards (including live audience phone votes) with big-screen drumroll reveals, then export Excel/PDF standings and share every scout's personal times and printable PDF certificate.
          </p>
        </article>
      </div>
    </div>
  </section>

  <section id="timers" class="dnl-section">
    <div class="dnl-container">
      <div class="dnl-section-head">
        <p class="dnl-kicker">Hardware &amp; Timing</p>
        <h2>Works with electronic track timers—or no timer at all</h2>
        <p>Connect directly via Chrome/Edge Browser Timer (Web Serial) or local USB in Desktop mode—no Java runtime or driver hunt required.</p>
      </div>
      <div class="dnl-grid-2">
        <div class="dnl-card">
          <div class="dnl-card-label" style="color:var(--dnl-ok-fg)">Tested &amp; Verified</div>
          <h3>Ready for race day</h3>
          <p>Verified directly on hardware and in live race rehearsals.</p>
          <div class="dnl-chips">
            <span class="dnl-chip dnl-chip-ok">Micro Wizard FastTrack (K / Q / P-series)</span>
            <span class="dnl-chip dnl-chip-info">Phone Finish-Line (No Timer)</span>
            <span class="dnl-chip dnl-chip-info">Built-in Simulated Timer</span>
          </div>
        </div>
        <div class="dnl-card">
          <div class="dnl-card-label" style="color:var(--dnl-subtle)">Supported Profiles (Untested on Hardware)</div>
          <h3>Built-in serial profiles</h3>
          <p>Ported from DerbyNet's timer profiles—verify ahead of race day with Timer Test.</p>
          <div class="dnl-chips">
            <span class="dnl-chip">BestTrack / The Champ (SmartLine &amp; SRM)</span>
            <span class="dnl-chip">The Judge (New Directions)</span>
            <span class="dnl-chip">NewBold DT / TURBO / DerbyStick</span>
            <span class="dnl-chip">PDT Timer</span>
            <span class="dnl-chip">Derby Magic</span>
            <span class="dnl-chip">Bert Drake &amp; JIT Racemaster</span>
            <span class="dnl-chip">Super Timer II</span>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section id="faq" class="dnl-section dnl-section-alt">
    <div class="dnl-container-narrow">
      <div class="dnl-section-head" style="text-align:center;margin-left:auto;margin-right:auto;">
        <p class="dnl-kicker">FAQ</p>
        <h2>Common questions from Derby Chairs</h2>
      </div>
      <div class="dnl-faq-list">
        <details class="dnl-faq" open>
          <summary>
            <span>What if our church gym or school hall has unreliable Wi-Fi?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            Download your race as a single <code class="dnl-code">.zip</code> file the night before and open it in DerbyNext Desktop on your laptop (Mac, Windows, or Linux). It runs 100% offline with local SQLite and lets phones and TVs connect over a simple local router—then upload the finished <code class="dnl-code">.zip</code> back to derbynext.org afterward to share results with families.
          </p>
        </details>
        <details class="dnl-faq">
          <summary>
            <span>Will it work with our existing track timer?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            <strong>Micro Wizard FastTrack</strong> timers (K-, Q-, and P-series) have been tested directly on hardware via both Chrome/Edge Web Serial and local USB. Profiles for BestTrack ("The Champ"), The Judge, NewBold, PDT, Derby Magic, Bert Drake, JIT Racemaster, and Super Timer II are also built in (supported, though not yet hardware-tested—try them ahead of race day on the Timer page). No electronic timer? Tap finishing order on a volunteer's phone at the finish line.
          </p>
        </details>
        <details class="dnl-faq">
          <summary>
            <span>How do parents find their pack's race?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            Each hosted race is private by default with its own web address and printable QR code. Families don't need to create accounts—ask your race organizer for your pack's link or QR code to pre-register, follow upcoming heats, and view your scout's results.
          </p>
        </details>
        <details class="dnl-faq">
          <summary>
            <span>Can we reuse our setup next year or open an older DerbyNet race?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            Yes. Copy Setup lets you bring last year's groups, awards, scenes, and track settings into a fresh race without carrying over old racers or results—directly from an existing race or any <code class="dnl-code">.zip</code> / <code class="dnl-code">.sqlite</code> backup. DerbyNext also opens existing DerbyNet SQLite race databases.
          </p>
        </details>
      </div>
    </div>
  </section>

  <section class="dnl-section">
    <div class="dnl-container">
      <div class="dnl-cta-box">
        <div>
          <h2>Make this year's derby the smoothest one yet.</h2>
          <p>Sign in to set up your hosted race, rehearse with a simulated practice derby tonight, or grab the open-source code to run locally at the track.</p>
        </div>
        <div class="dnl-cta-actions">
          <a href="/account" class="dnl-btn dnl-btn-primary">Sign in to run a race</a>
          <a href="https://github.com/psunkari/derbynext" class="dnl-btn dnl-btn-ghost-dark" target="_blank" rel="noopener noreferrer">Open Source on GitHub</a>
        </div>
      </div>
    </div>
  </section>
</main>

<footer class="dnl-footer">
  <div class="dnl-container dnl-footer-inner">
    <span>DerbyNext &mdash; Open-source (MIT) Pinewood Derby race manager.</span>
    <span>Looking for a family race? Ask your race organizer for the race link or QR code. &middot; <a href="/account">Organizer Sign In</a></span>
  </div>
</footer>

${LANDING_SCRIPT}
</body>
</html>
`;
}
