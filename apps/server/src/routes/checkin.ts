// Check-in: checking a racer in or out, and the check-in roster.

import { racerName, heatName } from '../domain/race-events.ts';
import { hosted } from '../db/race-db.ts';
import { currentSchema } from '../db/schema.ts';
import { Photos } from '../domain/photos.ts';
import {
  barcodeToRacerId,
  jsonTableRowForId,
  nextCarNumbers,
  parseBoolFlag,
} from '../domain/racers.ts';
import { action, field, notAuthorized, query, refuse } from '../calls/define.ts';
import { Permission } from '../session/permissions.ts';

const RENDER_LISTVIEW = '200x200';

function orderBy(order: string): string {
  switch (order) {
    // Racers alike in the order asked for come in the order they were added
    case 'car': return 'carnumber, lastname, firstname, RegistrationInfo.racerid';
    case 'class': return 'class_sort, lastname, firstname, RegistrationInfo.racerid';
    case 'rank': return 'class_sort, rank_sort, lastname, firstname, RegistrationInfo.racerid';
    case 'checkin': return 'seq DESC, RegistrationInfo.racerid';
    default: return 'lastname, firstname, RegistrationInfo.racerid';
  }
}

/** Checks a racer in (or, with value 0 and permission to, out), by id or barcode. */
export const racerPass = action({
  name: 'racer.pass',
  permission: Permission.CheckInRacers,
  ready: currentSchema,
  input: { racer: field.int(0), barcode: field.optText(), value: field.bool(true) },
  async run({ db, hasPermission, log }, input) {
    let racerid = input.racer;
    let warnings: string[] | undefined;
    if (input.barcode !== undefined) {
      racerid = (await barcodeToRacerId(db, input.barcode, (w) => { warnings = w; })).racerid;
    }
    const extra = warnings ? { warnings } : {};
    if (racerid === 0) refuse('notunique', 'Need to identify racer uniquely.', { ...extra, reload: true }, 400);
    if ((await db.value<number>(
      'SELECT COUNT(*) FROM RaceChart WHERE racerid = :racerid AND (finishtime IS NOT NULL OR finishplace IS NOT NULL)',
      { racerid },
    ) ?? 0) !== 0) {
      refuse('alreadyscheduled', 'Schedule data already exists for this racer', { ...extra, reload: true });
    }
    if (!input.value && !hasPermission(Permission.RevertCheckIn)) notAuthorized();

    await db.run(
      'UPDATE RegistrationInfo SET PassedInspection = :value, checkin_time = :now WHERE RacerID = :racer',
      { value: input.value ? 1 : 0, now: Date.now(), racer: racerid },
    );
    log(`${input.value ? 'Checked in' : 'Cancelled the check-in of'} ${await racerName(db, racerid)}`);
    const details = input.value
      ? await db.one<{ class: string; firstname: string; lastname: string }>(
        'SELECT class, firstname, lastname FROM RegistrationInfo'
        + ' INNER JOIN Classes ON Classes.classid = RegistrationInfo.classid WHERE racerid = :racerid',
        { racerid },
      )
      : undefined;
    return { ...extra, ...(details ? { details } : {}) };
  },
});

export interface CheckinRacer {
  racerid: number;
  firstname: string;
  lastname: string;
  carnumber: number;
  carname: string;
  partitionid: number;
  partition: string;
  note_from: string;
  headshot: string;
  car_photo: string;
  classid: number;
  class: string;
  rankid: number;
  rank: string;
  passed: boolean;
  seq: number;
}

/** The check-in roster, in the order asked for; or one racer, by id or barcode (a new barcode adds a racer). */
export const racerList = query({
  name: 'racer.list',
  ready: currentSchema,
  input: {
    order: field.oneOf(['name', 'car', 'class', 'rank', 'checkin'], 'name'),
    render: field.textOr(RENDER_LISTVIEW),
    racerid: field.optInt(),
    barcode: field.optText(),
  },
  async run({ db, session, hasPermission }, input) {
    if ((hosted() || input.barcode) && !hasPermission(Permission.CheckInRacers)) {
      refuse('notauthorized', 'Not authorized -- please see race coordinator', {}, 403);
    }
    const photos = await Photos.load(db, session.cwd);
    const headshot = photos.head().lookup(input.render);
    const carphoto = photos.car().lookup(input.render);
    if (!headshot || !carphoto) refuse('bad-input', `There is no photo size ${input.render}`, {}, 400);

    const reply: { warnings?: string[]; 'new-row'?: unknown; 'car-numbers'?: unknown; racers?: CheckinRacer[] } = {};
    let where = '';
    const params: Record<string, number> = {};
    if (input.racerid) {
      where = ' WHERE racerid = :racerid';
      params.racerid = input.racerid;
    }
    if (input.barcode) {
      where = ' WHERE racerid = :racerid';
      const { racerid, created } = await barcodeToRacerId(db, input.barcode, (w) => { reply.warnings = w; });
      params.racerid = racerid;
      if (created) {
        reply['new-row'] = await jsonTableRowForId(db, photos, racerid);
        reply['car-numbers'] = await nextCarNumbers(db);
      }
    }

    const rows = await db.all<Record<string, unknown>>(
      'SELECT racerid, firstname, lastname, carnumber, carname, imagefile, carphoto,'
      + ' Classes.sortorder AS class_sort, Ranks.sortorder AS rank_sort,'
      + ' partitionid, (SELECT name FROM Partitions WHERE partitionid = RegistrationInfo.partitionid) AS partition, note,'
      + ' RegistrationInfo.classid, class, RegistrationInfo.rankid, rank, passedinspection, exclude,'
      + ' COALESCE(checkin_time, 0) AS seq'
      + ' FROM RegistrationInfo INNER JOIN Classes ON RegistrationInfo.classid = Classes.classid'
      + ' INNER JOIN Ranks ON RegistrationInfo.rankid = Ranks.rankid'
      + where + ' ORDER BY ' + orderBy(input.order),
      params,
    );
    reply.racers = rows.map((row) => ({
      racerid: row.racerid as number,
      firstname: row.firstname as string,
      lastname: row.lastname as string,
      carnumber: row.carnumber as number,
      carname: row.carname as string,
      partitionid: row.partitionid as number,
      partition: row.partition as string,
      note_from: row.note as string,
      headshot: headshot.renderUrl(String(row.imagefile ?? '')),
      car_photo: carphoto.renderUrl(String(row.carphoto ?? '')),
      classid: row.classid as number,
      class: row.class as string,
      rankid: row.rankid as number,
      rank: row.rank as string,
      passed: parseBoolFlag(row.passedinspection),
      seq: row.seq as number,
    }));
    return reply;
  },
});

export const checkinCalls = [racerPass, racerList] as const;
