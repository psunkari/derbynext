// Plain-English Youth Safety & Privacy page (/privacy) for parents, Scout
// leaders, and chartering organizations using DerbyNext.

import { renderSiteShell } from './site-shell.ts';

export function renderPrivacyPage(opts?: { hosted?: boolean }): string {
  const isHosted = opts?.hosted ?? true;
  return renderSiteShell(
    {
      title: 'Youth Safety & Privacy',
      subtitle: isHosted ? 'Hosted Pinewood Derby' : 'Local Race Server',
      narrow: true,
      headerLinks: isHosted ? [{ label: 'Home', href: '/' }, { label: 'Organizer Sign In', href: '/account' }] : [{ label: 'Back to Race', href: '/' }],
    },
    `<div class="dn-stack">
  <div class="dn-page-head">
    <div>
      <div class="phase">Privacy &amp; Youth Protection</div>
      <h1>Youth Safety &amp; Privacy Notice</h1>
      <p>Plain-English summary of what DerbyNext collects, how it is used during a race, and how youth privacy is protected.</p>
    </div>
  </div>

  <div class="dn-card dn-stack-sm">
    <h2 style="margin:0;font-size:17px">1. For Parents, Guardians &amp; Adult Volunteers (18+)</h2>
    <p style="margin:0">
      DerbyNext does not create youth accounts and is not directed to children under 13 to submit personal information on their own.
      In accordance with the Children’s Online Privacy Protection Act (COPPA) and Scouting youth-protection standards,
      <strong>parents, legal guardians, or authorized adult race volunteers</strong> enter racer registration details on a child’s behalf.
      Volunteer organizer accounts and role invitations are strictly for adults (18+); youth email addresses and phone numbers are never collected.
    </p>
  </div>

  <div class="dn-card dn-stack-sm">
    <h2 style="margin:0;font-size:17px">2. What Information Is Collected</h2>
    <ul style="margin:0;padding-left:20px;line-height:1.6">
      <li><strong>Racer entries (entered by a parent/guardian or adult volunteer):</strong> First name, last name, racing group/den, car number, optional car nickname, and optional car or racer photo. DerbyNext never asks for dates of birth, home addresses, phone numbers, schools, or Scouting member IDs.</li>
      <li><strong>Uploaded photos:</strong> EXIF, GPS location coordinates, camera serials, and comment metadata are automatically stripped from JPEG and PNG uploads so household or venue coordinates are never stored or shared.</li>
      <li><strong>Adult volunteer accounts (hosted derbynext.org only):</strong> Adult organizer email address and optional display name, used solely to sign in and manage assigned races.</li>
      <li><strong>Essential cookies only:</strong> DerbyNext uses strictly necessary HTTP-only cookies to remember an adult volunteer’s sign-in session or a family’s own sign-up link on that phone. There are zero advertising cookies, cross-site trackers, or third-party analytics scripts.</li>
    </ul>
  </div>

  <div class="dn-card dn-stack-sm">
    <h2 style="margin:0;font-size:17px">3. How Information Is Used &amp; Displayed</h2>
    <ul style="margin:0;padding-left:20px;line-height:1.6">
      <li><strong>Private &amp; unlisted races:</strong> Hosted races are never listed in a public directory and include <code class="dn-mono">noindex, nofollow</code> headers so search engines do not index them.</li>
      <li><strong>First name + last initial by default:</strong> New races default to showing <strong>first name and last initial</strong> (for example, <em>“Maya C.”</em>) on venue TVs, projectors, and exported standings, while adult check-in volunteers and each family’s own printable PDF certificate still use the racer’s full name.</li>
      <li><strong>Family-scoped phone pages:</strong> Each family’s sign-up link shows only that family’s own racer(s), check-in status, heats, times, and certificate—never the full unit roster or other children’s results.</li>
      <li><strong>Car-only audience voting:</strong> When audience design voting is enabled, ballots display only car numbers, groups, and car photos—never youth names or racer headshots.</li>
      <li><strong>Optional photos &amp; opt-outs:</strong> Racer photos and finish-line replay videos are completely optional. Units should honor parent photo/talent-release opt-outs and aim finish-line replay cameras strictly at the track lanes.</li>
    </ul>
  </div>

  <div class="dn-card dn-stack-sm">
    <h2 style="margin:0;font-size:17px">4. Data Retention &amp; Deletion</h2>
    <p style="margin:0">
      <strong>On hosted derbynext.org:</strong> Personal media and family tokens—including racer photos, car photos, replay videos, family sign-up links, and browser sessions—are <strong>automatically deleted 30 days after the race date</strong> (with a reminder emailed to race Owners 7 days beforehand so they can download a <code class="dn-mono">.zip</code> archive or use a one-time 30-day extension).
      A race Owner can also delete hosted photos and family sign-up links <strong>immediately</strong> after race day from the <strong>Backups</strong> page, or delete racers and results at any time.
    </p>
    <p style="margin:8px 0 0">
      <strong>On Local Desktop:</strong> All race data stays in a local SQLite folder on the organizer’s own computer; nothing is sent to derbynext.org unless an organizer chooses to import a backup online.
    </p>
  </div>

  <div class="dn-card dn-stack-sm">
    <h2 style="margin:0;font-size:17px">5. No Data Selling, Ads, or One-on-One Youth Messaging</h2>
    <p style="margin:0">
      DerbyNext never sells, rents, or shares personal data with advertisers or data brokers, and includes no chat, direct messaging, or public comment features.
      Parents who wish to review, update, or remove their child’s entry should contact their unit’s adult race organizer; hosted site inquiries can also be reported via <a class="dn-link" href="https://github.com/psunkari/derbynext/issues" target="_blank" rel="noopener noreferrer">GitHub Issues</a>.
    </p>
    <p class="dn-muted" style="margin:8px 0 0;font-size:12.5px">
      DerbyNext is an independent open-source project (MIT License) and is not affiliated with or endorsed by Scouting America or Awana Clubs International.
      Pinewood Derby and Cub Scouts are registered trademarks of Scouting America; Awana is a registered trademark of Awana Clubs International.
    </p>
  </div>
</div>`,
  );
}
