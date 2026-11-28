// /checkin: check racers in. Everything the page shows comes from
// /api/checkin-table: every racer with what the check-in table needs, the
// dens, next car numbers, and what this user may do.

import { publicPhones } from '../domain/phones.ts';
import type { AppContext } from '../app-context.ts';
import { html } from '../http/html.ts';
import { Photos } from '../domain/photos.ts';
import { CHECKIN_TABLE_SELECT_FROM, nextCarNumbers, parseCarNumbering, xbsAwardName } from '../domain/racers.ts';
import { hasPermission } from '../http/middleware.ts';
import type { Router } from '../http/router.ts';
import { preferredUrls } from '../http/server-urls.ts';
import { mobileCheckinToken } from '../session/mobile-checkin-token.ts';
import { Permission } from '../session/permissions.ts';
import { registerModernPage, registerPageApi } from './modern-page.ts';

const truthy = (v: unknown) => v !== null && v !== undefined && v !== 0 && v !== '0' && v !== '' && v !== false;

export function registerCheckinPage(router: Router, app: AppContext): void {
  registerPageApi(router, app, '/api/checkin-table', Permission.CheckInRacers, async ({ db, settings, session }) => {
    const photos = await Photos.load(db, session.cwd);
    const head = photos.head().lookupOrAny('200x200')!;
    const car = photos.car().lookupOrAny('200x200')!;
    const xbsName = await xbsAwardName(db);
    const rows = await db.all<Record<string, unknown>>(CHECKIN_TABLE_SELECT_FROM
      + ' ORDER BY lastname, firstname', { xbs_award_name: xbsName });
    const raced = new Set((await db.all<{ racerid: number }>(
      'SELECT DISTINCT racerid FROM RaceChart WHERE finishtime IS NOT NULL OR finishplace IS NOT NULL')).map((r) => r.racerid));
    const labels = settings.labels();
    const numbering = await parseCarNumbering(db);
    return {
      labels: { partition: labels.partition.singular, partitions: labels.partition.plural },
      useXbs: settings.boolean('use-xbs'),
      xbsName,
      numbering: { smallest: numbering.smallest, byPartition: numbering.mult !== 0 },
      barcodeAction: session.barcode_action ?? 'locate',
      may: {
        add: hasPermission(session, Permission.RegisterNewRacer),
        edit: hasPermission(session, Permission.EditRacer),
        revert: hasPermission(session, Permission.RevertCheckIn),
        photos: hasPermission(session, Permission.PhotoUpload),
        xbs: hasPermission(session, Permission.CheckInRacers),
        setUp: hasPermission(session, Permission.SetUp),
        // Family links only at a race that uses families' phones
        familyLink: publicPhones(settings),
      },
      partitions: await db.all<{ partitionid: number; name: string; count: number }>('SELECT partitionid, name,'
        + ' (SELECT COUNT(*) FROM RegistrationInfo WHERE RegistrationInfo.partitionid = Partitions.partitionid) AS count'
        + ' FROM Partitions ORDER BY sortorder'),
      nextCarNumbers: await nextCarNumbers(db),
      racers: rows.map((r) => ({
        racerid: Number(r.racerid),
        carnumber: r.carnumber ?? '',
        firstname: String(r.firstname ?? ''),
        lastname: String(r.lastname ?? ''),
        carname: String(r.carname ?? ''),
        note: String(r.note ?? ''),
        partitionid: Number(r.partitionid),
        partition: String(r.partition_name ?? ''),
        partitionOrder: Number(r.partition_sortorder ?? 0),
        group: String(r.class ?? ''),
        subgroup: String(r.rank ?? ''),
        passed: truthy(r.passedinspection),
        exclude: truthy(r.exclude),
        xbs: truthy(r.xbs),
        scheduled: truthy(r.scheduled),
        raced: raced.has(Number(r.racerid)),
        headshot: truthy(r.imagefile) ? '/' + head.urlForRow(r) : '',
        carphoto: truthy(r.carphoto) ? '/' + car.urlForRow(r) : '',
      })),
    };
  });

  registerModernPage(router, app, {
    path: '/checkin',
    title: 'Check-In',
    heading: 'Check-In',
    nav: 'checkin',
    phase: 'Prepare',
    permission: Permission.CheckInRacers,
    signInAs: 'race crew or the Race Coordinator to check racers in',
    root: 'dn-checkin-root',
    scripts: ['/js/qrcode.min.js', '/js/facedetection.js'],
    actions: (ctx) => {
      const perms = ctx.session.role === '' ? ctx.session.anonymousPermissions : ctx.session.permissions;
      const maySetUp = (perms & Permission.SetUp) !== 0;
      const mayPrint = (perms & Permission.AssignRacerImage) !== 0;
      return html`${maySetUp ? html`<a class="dn-btn" href="family-signup">Family Sign-Up</a>` : ''}${mayPrint ? html`<a class="dn-btn" href="print">Print Car Tags</a>` : ''}`;
    },
    props: async (ctx) => ({
      mobileUrl: `${preferredUrls(ctx.req, ctx.site.configDir, true)[0] ?? ''}/mcheckin?tok=${await mobileCheckinToken(ctx.settings, 12 * 60)}`,
    }),
  });
}
