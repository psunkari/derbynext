// Public marketing home page for hosted DerbyNext (derbynext.org /).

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

  var tabs = document.querySelectorAll('.dnl-tab');
  var panels = {
    projector: document.getElementById('shot-projector'),
    home: document.getElementById('shot-home'),
    console: document.getElementById('shot-console'),
    checkin: document.getElementById('shot-checkin')
  };
  for (var i = 0; i < tabs.length; i++) {
    tabs[i].addEventListener('click', function () {
      var key = this.getAttribute('data-shot');
      for (var j = 0; j < tabs.length; j++) {
        tabs[j].classList.toggle('active', tabs[j] === this);
      }
      for (var k in panels) {
        if (panels[k]) panels[k].classList.toggle('active', k === key);
      }
    });
  }
})();</script>`;

export function renderLandingPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>DerbyNext — Pinewood Derby Race Manager</title>
<meta name="description" content="Free, open-source Pinewood Derby software that volunteers actually enjoy using. Prep online or run locally on your laptop with phone check-in, live TV screens, awards, and USB track timers."/>
<meta property="og:title" content="DerbyNext — Pinewood Derby Race Manager"/>
<meta property="og:description" content="Run your Pinewood Derby from any laptop, phone, and TV—online ahead of race day or locally at the track."/>
<meta property="og:type" content="website"/>
<link rel="icon" href="/favicon.ico" sizes="any"/>
<link rel="icon" href="/img/derbynext-logo.svg" type="image/svg+xml"/>
<link rel="apple-touch-icon" href="/img/apple-touch-icon.png"/>
<link rel="stylesheet" type="text/css" href="/css/landing.css"/>
${THEME_INIT_SCRIPT}
</head>
<body class="dnl-body" id="top">

<div class="dnl-hero-band">
  <header class="dnl-header">
    <div class="dnl-container dnl-header-inner">
      <a href="/" class="dnl-brand">
        <img src="/img/derbynext-logo.svg" alt="" width="32" height="32"/>
        <span class="dnl-brand-name">DerbyNext</span>
      </a>
      <nav class="dnl-nav" aria-label="Primary">
        <a href="#screens" class="dnl-nav-link">Screens</a>
        <a href="#how-it-works" class="dnl-nav-link">How Race Day Works</a>
        <a href="#privacy" class="dnl-nav-link">Youth Privacy</a>
        <a href="#faq" class="dnl-nav-link">Questions</a>
      </nav>
      <div class="dnl-nav-actions">
        <button id="dn-theme-btn" class="dnl-theme-toggle" type="button" aria-label="Light or dark"></button>
        <a href="/account" class="dnl-btn dnl-btn-primary dnl-btn-sm">Organizer Sign In</a>
      </div>
    </div>
  </header>

  <section class="dnl-hero">
    <p class="dnl-eyebrow">Built for Cub Scout Packs, Awana Clubs &amp; Community Derbies</p>
    <h1>Pinewood Derby software that volunteers actually enjoy using.</h1>
    <p class="dnl-hero-lead">
      No Windows-only installs, no juggling spreadsheets at check-in, and no scrambling when the gym Wi-Fi drops. Prep online with your committee, then run race day from any laptop, phone, and TV.
    </p>
    <div class="dnl-hero-cta">
      <a href="/account" class="dnl-btn dnl-btn-primary">Start a Race Online</a>
      <a href="#screens" class="dnl-btn dnl-btn-ghost-dark">See What Race Day Looks Like</a>
    </div>
    <p class="dnl-family-note">
      <strong>Attending a pack race?</strong> Ask your race organizer for your pack's private link or QR code.
    </p>
    <div class="dnl-hero-meta">
      <span><strong>Free &amp; Open Source</strong> (MIT)</span>
      <span><strong>Private by Default</strong></span>
      <span>Tested on <strong>Micro Wizard FastTrack</strong> (+ 11 other timers)</span>
      <span>Runs <strong>Online or Locally</strong></span>
    </div>
  </section>
</div>

<main>
  <section class="dnl-section">
    <div class="dnl-container">
      <div class="dnl-switch-card">
        <div class="dnl-switch-col">
          <div class="dnl-card-label">Instead of one track laptop</div>
          <h3>Everyone pitches in from their phone</h3>
          <p>Hand check-in volunteers a QR code to inspect cars and snap car photos. Hand judges a ballot link. Put live heats on every projector and parent phone—no apps to install.</p>
        </div>
        <div class="dnl-switch-col">
          <div class="dnl-card-label">Instead of race-day surprises</div>
          <h3>Rehearse the whole derby first</h3>
          <p>Run a 10-minute Practice Derby with pretend scouts and the built-in simulated timer—then reset cleanly to zero before real check-in opens.</p>
        </div>
        <div class="dnl-switch-col">
          <div class="dnl-card-label">Instead of locked formats</div>
          <h3>Keep your pack's history in one .zip</h3>
          <p>Download a complete <code class="dnl-code">.zip</code> backup anytime, run locally on Mac/Windows/Linux, and copy last year's dens &amp; awards straight into next year's race.</p>
        </div>
      </div>
    </div>
  </section>

  <section id="screens" class="dnl-section dnl-section-alt">
    <div class="dnl-container">
      <div class="dnl-showcase-top">
        <div class="dnl-section-head" style="margin-bottom: 0;">
          <p class="dnl-section-kicker">Inside DerbyNext</p>
          <h2>See what scouts, parents &amp; volunteers see</h2>
          <p>Pair any TV or projector in the hall, run heats from one calm console, and check cars in fast.</p>
        </div>
        <div class="dnl-tabs" role="tablist" aria-label="Product views">
          <button type="button" class="dnl-tab active" data-shot="home">Organizer Home</button>
          <button type="button" class="dnl-tab" data-shot="console">Race Console</button>
          <button type="button" class="dnl-tab" data-shot="checkin">Check-In &amp; Cars</button>
          <button type="button" class="dnl-tab" data-shot="projector">TV / Projector</button>
        </div>
      </div>

      <div class="dnl-shot-frame">
        <div id="shot-home" class="dnl-shot-panel active">
          <img class="dnl-shot-img" src="/img/preview-home.webp" alt="DerbyNext Organizer Home showing race-day readiness cards and the guided 6-step derby checklist" loading="eager"/>
          <div class="dnl-shot-caption">
            <strong>Organizer Home &amp; 6-Step Checklist:</strong> Live readiness summary at a glance and six guided steps from planning to sharing certificates—with the next step lit up so first-time volunteers always know what comes next.
          </div>
        </div>
        <div id="shot-console" class="dnl-shot-panel">
          <img class="dnl-shot-img" src="/img/preview-console.webp" alt="DerbyNext Coordinator Race Console showing lane colors, heat results, and round controls" loading="eager"/>
          <div class="dnl-shot-caption">
            <strong>Coordinator Race Console:</strong> Schedule rounds in one click, watch live timer results come in automatically, re-run a heat if a car jumps the track, or queue up Den rounds and Grand Finals.
          </div>
        </div>
        <div id="shot-checkin" class="dnl-shot-panel">
          <img class="dnl-shot-img" src="/img/preview-checkin.webp" alt="DerbyNext Check-In table showing passed inspection badges, car photos, barcode scanning, and roster import" loading="eager"/>
          <div class="dnl-shot-caption">
            <strong>Check-In &amp; Inspection:</strong> Import a spreadsheet or use Family Sign-Up, print barcode car tags, and check cars in from laptops or multiple volunteer phones—with car photos and optional racer photos.
          </div>
        </div>
        <div id="shot-projector" class="dnl-shot-panel">
          <img class="dnl-shot-img" src="/img/preview-now-racing.webp" alt="DerbyNext Now Racing big-screen display showing 4-lane finish times, places, and Up Next heat" loading="eager"/>
          <div class="dnl-shot-caption">
            <strong>Big-Screen Now Racing Display:</strong> Pair any smart TV or projector with a short code. Reveals finish places with dramatic countdowns while calling the next heat's scouts to the track.
          </div>
        </div>
      </div>
    </div>
  </section>

  <section id="how-it-works" class="dnl-section">
    <div class="dnl-container">
      <div class="dnl-section-head">
        <p class="dnl-section-kicker">Race-Day Flow</p>
        <h2>How your derby unfolds</h2>
        <p>Designed around the real rhythm—and real curveballs—of a pack Pinewood Derby.</p>
      </div>
      <div class="dnl-timeline">
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">2 Weeks Before</div>
            <h3 class="dnl-step-title">Plan, Import &amp; Family Sign-Up</h3>
          </div>
          <p class="dnl-step-desc">
            Set up Lions through Arrows of Light plus Sibling &amp; Adult "Outlaw" divisions, import your roster from a CSV or Excel spreadsheet, or send families a private link and QR code to pre-register their cars and upload car photos ahead of time.
          </p>
        </article>
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">Race Morning</div>
            <h3 class="dnl-step-title">Fast Check-In &amp; Pit Photos</h3>
          </div>
          <p class="dnl-step-desc">
            Weigh cars, print barcode car tags, and check scouts in from multiple volunteer phones simultaneously. Car photos (and optional racer photos) immediately appear on the Welcome and Now Racing displays—and late arrivals can be added right up to race start.
          </p>
        </article>
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">Heat After Heat</div>
            <h3 class="dnl-step-title">Balanced Lanes, Live Screens &amp; Replay</h3>
          </div>
          <p class="dnl-step-desc">
            Every car runs once per lane on balanced rotation schedules across Den rounds and Pack Grand Finals. Plug your USB timer into Chrome/Edge on any laptop—or tap finishes on a phone—with one-click heat re-runs, broken-lane masking, hands-free heat progression, and optional finish-line video replay.
          </p>
        </article>
        <article class="dnl-step">
          <div>
            <div class="dnl-step-when">Awards Ceremony</div>
            <h3 class="dnl-step-title">Drumroll Reveals, Exports &amp; Certificates</h3>
          </div>
          <p class="dnl-step-desc">
            Present automatic speed trophies (with an optional "one trophy per scout" rule) alongside judged design awards and audience phone votes with big-screen reveals—then export Excel/PDF standings and share every scout's personal times and printable PDF certificate.
          </p>
        </article>
      </div>
    </div>
  </section>

  <section id="privacy" class="dnl-section dnl-section-alt">
    <div class="dnl-container">
      <div class="dnl-section-head">
        <p class="dnl-section-kicker">Youth Protection &amp; Privacy</p>
        <h2>Built with youth privacy in mind</h2>
        <p>Packs shouldn't have to trade scout privacy for modern race-day convenience.</p>
      </div>
      <div class="dnl-privacy-grid">
        <article class="dnl-privacy-card">
          <h3>First Name + Last Initial (&ldquo;Maya C.&rdquo;) by Default</h3>
          <p>New races default to showing first name and last initial on venue TVs, projectors, and standings—while keeping full names for adult Check-In staff and each scout's personal PDF certificate. Hosted races are never listed publicly or indexed by search engines.</p>
        </article>
        <article class="dnl-privacy-card">
          <h3>Parent-Only Sign-Up &amp; Family-Scoped Links</h3>
          <p>Designed for parents and adult volunteers (18+)—no youth accounts, emails, or messaging. Each family's private phone link shows only their own child's check-in status, heats, times, and certificate, and audience ballots show car photos and numbers only.</p>
        </article>
        <article class="dnl-privacy-card">
          <h3>EXIF GPS Stripping &amp; 30-Day Media Cleanup</h3>
          <p>Location (EXIF/GPS) metadata is stripped automatically from every uploaded photo. On derbynext.org, photos, videos, and family links are purged 30 days after race day—with a 7-day reminder to download your <code class="dnl-code">.zip</code> archive, plus one-click immediate cleanup anytime.</p>
        </article>
        <article class="dnl-privacy-card">
          <h3>No Ads, No Tracking, 100% Local Option</h3>
          <p>Zero ads, third-party analytics, or data selling. And if your chartering organization prohibits cloud storage altogether, run the exact same app locally on your own laptop so zero data leaves the room.</p>
        </article>
      </div>
      <p class="dnl-privacy-more">Read our plain-English <a href="/privacy">Youth Safety &amp; Privacy Notice &rarr;</a></p>
    </div>
  </section>

  <section id="faq" class="dnl-section">
    <div class="dnl-container-narrow">
      <h2 class="dnl-faq-title">Common questions from Derby Chairs</h2>
      <div class="dnl-faq-list">
        <details class="dnl-faq" open>
          <summary>
            <span>What if our church gym or school hall has unreliable Wi-Fi?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            Download your race as a single <code class="dnl-code">.zip</code> file the night before and run DerbyNext locally on your Windows, Mac, or Linux laptop (with Node.js—no internet or database server needed). Phones and TVs connect over any simple local Wi-Fi router, and you can upload the finished <code class="dnl-code">.zip</code> back to derbynext.org afterward to share results with families.
          </p>
        </details>
        <details class="dnl-faq">
          <summary>
            <span>Will it work with our existing track timer—and what laptop do we need?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            <strong>Micro Wizard FastTrack</strong> timers (K-, Q-, and P-series) have been tested directly on hardware. Profiles for BestTrack ("The Champ"), The Judge, NewBold, PDT, Derby Magic, Bert Drake, JIT Racemaster, and Super Timer II are also built in (supported, though not yet hardware-tested—verify ahead of race day on the Timer page). Plug your USB serial cable into Chrome or Edge on any Windows, Mac, or Linux laptop; phones, tablets, and smart TVs work for check-in, judging, displays, or phone Finish-Line timing when you don't have an electronic timer.
          </p>
        </details>
        <details class="dnl-faq">
          <summary>
            <span>What if a car jumps the track, a lane sensor acts up, or a scout arrives late?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            You stay in full control from the Race Console: re-run or discard any heat in one click, mask out a broken track lane and regenerate remaining heats, or check in a late arrival without losing completed results.
          </p>
        </details>
        <details class="dnl-faq">
          <summary>
            <span>How do we get started—and how fast is a hosted race approved?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            Sign in on derbynext.org to create your pack's race. You and your invited co-organizers can plan dens, test your timer, and run a Practice Derby immediately; public family sign-up opens once the site's organizer approves your race (usually within a day). Prefer to run locally on your own laptop right now? Clone the open-source repository on GitHub and start it with <code class="dnl-code">npm start</code>.
          </p>
        </details>
        <details class="dnl-faq">
          <summary>
            <span>Is DerbyNext really free?</span>
            <span class="dnl-faq-chev" aria-hidden="true">&#9662;</span>
          </summary>
          <p>
            Yes — DerbyNext is completely free to use, both hosted online at derbynext.org and locally on your own laptop, with no license fees or paid add-ons. Optional donations to help cover cloud hosting expenses are always welcome, though never required.
          </p>
        </details>
      </div>
    </div>
  </section>

  <section class="dnl-section" style="padding-top: 8px;">
    <div class="dnl-container">
      <div class="dnl-cta-box">
        <h2>Make this year's derby the smoothest one yet.</h2>
        <p>Completely free to use online or locally on your track laptop — donations to help cover hosting expenses are always welcome.</p>
        <div class="dnl-cta-actions">
          <a href="/account" class="dnl-btn dnl-btn-primary">Sign in to run a race</a>
          <a href="https://github.com/psunkari/derbynext" class="dnl-btn dnl-btn-ghost-dark" target="_blank" rel="noopener noreferrer">Open Source on GitHub</a>
        </div>
      </div>
    </div>
  </section>
</main>

<footer class="dnl-footer">
  <div class="dnl-container dnl-footer-stack">
    <div class="dnl-footer-inner">
      <span>DerbyNext &mdash; Open-source (MIT) Pinewood Derby race manager. Derived from <a href="https://derbynet.org" target="_blank" rel="noopener noreferrer">DerbyNet</a> &mdash; thank you to the DerbyNet team and community for building the foundation.</span>
      <span><a href="/privacy">Youth Privacy</a> &middot; <a href="https://github.com/psunkari/derbynext/issues" target="_blank" rel="noopener noreferrer">Questions &amp; Support</a> &middot; <a href="/account">Organizer Sign In</a></span>
    </div>
    <p class="dnl-footer-legal">
      DerbyNext is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Scouting America or Awana Clubs International. Pinewood Derby&reg; and Cub Scouts&reg; are registered trademarks of Scouting America; Awana&reg; is a registered trademark of Awana Clubs International.
    </p>
  </div>
</footer>

${LANDING_SCRIPT}
</body>
</html>
`;
}
