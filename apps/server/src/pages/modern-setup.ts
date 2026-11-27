// /setup: the race's database (make a new race, open another, or a
// database file), its schema, getting racers and awards in, preferences,
// and clearing things out. It works even when the race database can't be
// opened, so a broken set-up can be fixed here.

import { basename, dirname } from 'node:path';
import type { AppContext } from '../app-context.ts';
import { sqlitePath } from '../app-context.ts';
import { html } from '../http/html.ts';
import { Refusal } from '../calls/define.ts';
import { retentionSchedule } from '../accounts/retention.ts';
import { raceRetentionInfo } from '../db/race-db.ts';
import { exportRaceZip, importRaceArchive } from '../domain/race-archive.ts';
import { parseMultipart } from '../http/multipart.ts';
import { currentRace } from '../http/race-context.ts';
import { raceFiles } from '../media/race-files.ts';
import { hasPermission, loadSession, openSessionDatabase } from '../http/middleware.ts';
import { sendHtml, sendJson } from '../http/router.ts';
import type { Router } from '../http/router.ts';
import { details, listStandardConfigs } from '../routes/setup.ts';
import { Permission } from '../session/permissions.ts';
import { renderShell } from '../ui/shell.ts';
import type { PageContext } from './pages.ts';
import { signInCard } from './modern-page.ts';
import { buildPageContext } from './modern.ts';

export function registerSetupPage(router: Router, app: AppContext): void {
  router.get('/api/setup-details', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    const headers: Record<string, string[]> = setCookies.length ? { 'set-cookie': setCookies } : {};
    if (!hasPermission(session, Permission.SetUp)) {
      sendJson(res, 403, { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator.' }, headers);
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    const d = await details(session, session.connection, dbCtx?.db ?? null) as {
      locked: boolean;
      database: { status: string; writable: boolean };
      schema: { status: string; button: string };
      purge: { nracers: number; nawards: number; nheats: number; nresults: number };
      groups: { status: string; label: string; plural: string };
    };
    const dataDir = typeof session.default_database_directory === 'string' ? session.default_database_directory : '';
    const file = sqlitePath(session.connection);
    const races = dataDir ? listStandardConfigs(dataDir, session.cwd).map((c) => ({ relpath: c.relpath, database: c.database })) : [];
    const race = currentRace();
    const ret = race ? await raceRetentionInfo(race.id!) : null;
    const sched = ret?.raceDate ? retentionSchedule(ret.raceDate, ret.extendedAt !== null) : null;
    sendJson(res, 200, {
      ok: true,
      locked: d.locked,
      configured: session.configured && dbCtx !== null,
      database: { file, folder: file ? dirname(file) : null, name: file ? basename(dirname(file)) : null, ...d.database },
      schema: d.schema,
      counts: d.purge,
      groups: { label: d.groups.label, plural: d.groups.plural },
      dataDir,
      races,
      ranks: dbCtx ? await dbCtx.db.value<number>('SELECT COUNT(*) FROM Classes') ?? 0 : 0,
      // Hosted: the race is the one at this address; no files to make, open or switch
      hosted: race !== undefined,
      // Hosted: how much of the race's room for photos and videos is used
      media: (await raceFiles()).usage(),
      retention: ret ? {
        raceDate: ret.raceDate,
        cleanupDate: sched?.cleanupDate ?? null,
        extended: ret.extendedAt !== null,
        cleanedAt: ret.cleanedAt,
        canExtend: Boolean(ret.raceDate) && ret.extendedAt === null && ret.cleanedAt === null && session.account?.race_role === 'owner',
      } : null,
    }, headers);
  });

  router.get('/api/race/download', async ({ req, res }) => {
    const { session, setCookies } = await loadSession(app, req);
    const headers: Record<string, string | string[]> = setCookies.length ? { 'set-cookie': setCookies } : {};
    if (!hasPermission(session, Permission.SetUp)) {
      sendJson(res, 403, { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator.' }, headers);
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { ok: false, code: 'not-configured', message: 'Race database not configured.' }, headers);
      return;
    }
    const files = await raceFiles();
    const { zip } = await exportRaceZip(dbCtx.db, dbCtx.settings, files, session.cwd);
    const name = (currentRace()?.slug ?? 'derbynext-race').replace(/[^A-Za-z0-9._-]+/g, '-');
    res.writeHead(200, {
      ...headers,
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${name}.zip"`,
      'content-length': String(zip.length),
      'cache-control': 'no-store',
    });
    res.end(zip);
  });

  router.post('/api/race/import', async ({ req, res, readBody }) => {
    const { session, setCookies } = await loadSession(app, req);
    const headers: Record<string, string | string[]> = setCookies.length ? { 'set-cookie': setCookies } : {};
    if (!hasPermission(session, Permission.SetUp)) {
      sendJson(res, 403, { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator.' }, headers);
      return;
    }
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(res, 503, { ok: false, code: 'not-configured', message: 'Race database not configured.' }, headers);
      return;
    }
    const body = await readBody(64 * 1024 * 1024);
    const form = parseMultipart(body, req.headers['content-type'] ?? '');
    const uploaded = form?.files.get('file');
    if (!uploaded || uploaded.data.length === 0) {
      sendJson(res, 400, { ok: false, code: 'no-file', message: 'Choose a .sqlite or .zip race file to import.' }, headers);
      return;
    }
    try {
      const files = await raceFiles();
      const race = currentRace();
      const raceFolder = typeof session.homedir === 'string' && session.homedir ? session.homedir : session.cwd;
      const result = await importRaceArchive(dbCtx.db, files, raceFolder, uploaded.data, uploaded.filename, {
        maxRacers: race?.maxRacers,
      });
      sendJson(res, 200, { ok: true, ...result }, headers);
    } catch (err) {
      if (err instanceof Refusal) {
        const status = err.code === 'racer-cap' || err.code === 'media-cap' ? 409 : 400;
        sendJson(res, status, { ok: false, code: err.code, message: err.message }, headers);
        return;
      }
      throw err;
    }
  });

  router.get('/setup', async ({ req, res, url }) => {
    const built = await buildPageContext(app, req, url);
    let ctx: PageContext;
    if (built) {
      ctx = built.ctx;
    } else {
      // No usable database: a page context without one, for the shell
      const { session } = await loadSession(app, req);
      ctx = {
        req, url, db: null, settings: null, database: null, cwd: session.cwd,
        site: { roles: session.roles, configDir: session.configdir, configDirAsGiven: session.configdir_raw,
          homedir: session.homedir as string | false | null, timezone: session.timezone, connection: session.connection,
          defaultDatabaseDirectory: typeof session.default_database_directory === 'string' ? session.default_database_directory : '' },
        session: { role: session.role, permissions: session.permissions, address: session.address,
          anonymousPermissions: session.anonymous_permissions, barcodeAction: session.barcode_action,
          ...(session.account ? { account: { email: session.account.email, name: session.account.name, raceRole: session.account.race_role } } : {}) },
        updateSession: async () => {},
      } as unknown as PageContext;
    }
    const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
    if ((perms & Permission.SetUp) === 0) {
      sendHtml(res, 403, String(renderShell(ctx, { title: 'Race Files', activeNav: 'setup' },
        signInCard(ctx, 'the Race Coordinator to set up the race'))));
      return;
    }
    const title = currentRace() ? 'Backups' : 'Race Files';
    const body = html`<div class="dn-stack">
      <div class="dn-page-head"><div><div class="phase">Before Race</div><h1>${title}</h1>
        <p>${currentRace() ? 'Back up and restore the race, bring settings from another race, and clear things out.'
          : 'Which race this is, backups, and copying settings from another race.'}</p></div></div>
      <div id="dn-setup-root" class="dn-stack"></div>
    </div>`;
    sendHtml(res, 200, String(renderShell(ctx, { title, activeNav: 'setup' }, body)));
  });
}
