// /kiosk: the page a display screen opens. The screen is known by its address
// (from the URL, remembered in its session, or made up from its network
// address); the Screens chooses what each address shows, and the page
// (apps/web/src/kiosk) switches displays itself as that changes.
// /kiosk?page=kiosks/<name>.kiosk shows one display without registering.
// Hosted, a screen is a paired display (accounts/devices.ts) going by its
// device's address; anyone else opening /kiosk is sent to pair the device,
// unless they may present awards there (an Owner or Coordinator trying it).

import { deviceKioskAddress } from '../accounts/race-access.ts';
import { hosted } from '../db/race-db.ts';
import { basePath, currentRace, racePath } from '../http/race-context.ts';
import type { AppContext } from '../app-context.ts';
import { html } from '../http/html.ts';
import { kioskPage } from '../domain/kiosks.ts';
import { loadSession, openSessionDatabase } from '../http/middleware.ts';
import { sendHtml } from '../http/router.ts';
import type { Router } from '../http/router.ts';
import { Permission } from '../session/permissions.ts';

function kioskDocument(attrs: { address?: string; page?: string; parameters?: string }): string {
  return String(html`<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>DerbyNext Kiosk</title>
<base href="${basePath()}"/>
<link rel="icon" href="/favicon.ico" sizes="any"/>
<link rel="icon" href="/img/derbynext-logo.svg" type="image/svg+xml"/>
<link rel="apple-touch-icon" href="/img/apple-touch-icon.png"/>
<link rel="stylesheet" type="text/css" href="/css/derbynext.css"/>
<link rel="stylesheet" type="text/css" href="/css/lane-colors.css"/>
<link rel="stylesheet" type="text/css" href="/css/kiosk.css"/>
<script type="module" src="/assets/derbynext.js"></script>
</head>
<body class="dn-kiosk-body">
<div id="dn-kiosk-app" data-address="${attrs.address ?? ''}" data-page="${attrs.page ?? ''}" data-parameters="${attrs.parameters ?? ''}"></div>
</body>
</html>
`);
}

export function registerKioskPages(router: Router, app: AppContext): void {
  router.get('/kiosk', async ({ req, res, url }) => {
    const q = url.searchParams;
    const { session } = await loadSession(app, req);
    if (!session.configured) return false;
    const atHostedRace = hosted() && currentRace() !== undefined;
    // A screen may show award presentations (hosted, a paired display may already)
    const changes: Parameters<AppContext['updateSession']>[2] = atHostedRace ? {} : { orPermissions: Permission.PresentAwards };
    const display = session.device?.kind === 'display' ? session.device : undefined;
    if (atHostedRace && (session.permissions & (Permission.PresentAwards | Permission.ViewRaceResults)) === 0) {
      res.writeHead(302, { location: racePath('/pair') });
      res.end();
      return;
    }
    if (!q.has('address') && !q.has('page')) {
      const address = display ? deviceKioskAddress(display) : session.address
        ?? `${(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')}+${req.socket.remotePort ?? ''}`;
      if (session.address === null && !display) changes.set = { address };
      const { setCookies } = await app.updateSession(req, req.headers.cookie, changes);
      res.writeHead(302, {
        location: racePath(`/kiosk?${new URLSearchParams({ address })}`),
        ...(setCookies.length ? { 'set-cookie': setCookies } : {}),
      });
      res.end();
      return;
    }
    // Hosted, a display shows only as itself
    if (display && q.has('address') && q.get('address') !== deviceKioskAddress(display)) {
      res.writeHead(302, { location: racePath(`/kiosk?${new URLSearchParams({ address: deviceKioskAddress(display) })}`) });
      res.end();
      return;
    }
    const { setCookies } = await app.updateSession(req, req.headers.cookie, changes);
    // The screen shows on the Screens as soon as it opens
    if (!q.has('page') && q.get('address')) {
      const dbCtx = await openSessionDatabase(session);
      if (dbCtx) {
        await kioskPage(dbCtx.db, q.get('address')!);
        if (display) {
          await dbCtx.db.run("UPDATE Kiosks SET name = :name WHERE address = :address AND COALESCE(name, '') = ''",
            { name: display.name, address: deviceKioskAddress(display) });
        }
      }
    }
    const body = q.has('page')
      ? kioskDocument({ page: q.get('page') ?? '', parameters: q.get('parameters') ?? '' })
      : kioskDocument({ address: q.get('address') ?? '' });
    if (setCookies.length) res.setHeader('set-cookie', setCookies);
    sendHtml(res, 200, body);
  });

  // The first modern display's address, kept working
  router.get('/kiosk/now-racing', async ({ req, res }) => {
    const { session } = await loadSession(app, req);
    if (!session.configured) return false;
    if (hosted() && currentRace() !== undefined && (session.permissions & (Permission.PresentAwards | Permission.ViewRaceResults)) === 0) {
      res.writeHead(302, { location: racePath('/pair') });
      res.end();
      return;
    }
    sendHtml(res, 200, kioskDocument({ page: 'kiosks/now-racing.kiosk' }));
  });
}
