// Renders a printable document (/render-document/<kind>/<Document>):
// gathers the racers or awards it's for, draws them, and returns the PDF, or
// the error that stopped it.

import { basename } from 'node:path';
import { TypedDb } from '../db/typed-db.ts';
import { Photos } from '../domain/photos.ts';
import { nextCarNumbers } from '../domain/racers.ts';
import { MAX_BLANKS } from './document.ts';
import type { PrintableDocument, PrintContext } from './document.ts';
import { AwardDocument } from './documents/award.ts';
import type { Award } from './documents/award.ts';
import { CarStickerDocument } from './documents/car-sticker.ts';
import { CarTagsDocument } from './documents/car-tags.ts';
import { CheckInCardDocument } from './documents/checkin-card.ts';
import { DriversLicenseBackDocument } from './documents/license-back.ts';
import { DriversLicenseDocument } from './documents/license.ts';
import { PitPassDocument } from './documents/pit-pass.ts';
import { RacerDocument } from './documents/racer.ts';
import type { Racer } from './documents/racer.ts';
import { ScheduleDocument } from './documents/schedule.ts';
import { SimpleAwardDocument } from './documents/simple-certificate.ts';
import { TrophyAwardDocument } from './documents/trophy-certificate.ts';
import type { Surface } from './surface.ts';

export type DocumentKind = 'racer' | 'award' | 'summary';

type DocumentClass = new (ctx: PrintContext, surface: Surface) => PrintableDocument<never>;

/**
 * Each document by the class name its URL uses, with what it's printed for.
 * An alias is an old name kept so saved links still work; the print page
 * doesn't list it.
 */
export const DOCUMENTS: Readonly<Record<string, { kind: DocumentKind; make: DocumentClass; alias?: true }>> = {
  CarSticker: { kind: 'racer', make: CarStickerDocument },
  CarTagsDocument: { kind: 'racer', make: CarTagsDocument },
  CheckInCardDocument: { kind: 'racer', make: CheckInCardDocument },
  DriversLicenseBackDocument: { kind: 'racer', make: DriversLicenseBackDocument },
  // The Awana license is now the same license, in Awana's colour
  AwanaDriversLicenseDocument: { kind: 'racer', make: DriversLicenseDocument, alias: true },
  DriversLicenseDocument: { kind: 'racer', make: DriversLicenseDocument },
  PitPassDocument: { kind: 'racer', make: PitPassDocument },
  TrophyAwardDocument: { kind: 'award', make: TrophyAwardDocument },
  // The gold cup certificate gave way to the trophy certificate
  GoldCupAwardDocument: { kind: 'award', make: TrophyAwardDocument, alias: true },
  SimpleAwardDocument: { kind: 'award', make: SimpleAwardDocument },
  ScheduleDocument: { kind: 'summary', make: ScheduleDocument },
};

export type RenderResult =
  | { pdf: Buffer }
  /** What went wrong, as a page */
  | { html: string }
  | { notFound: true };

interface RacerRow {
  racerid: number; carnumber: number; lastname: string | null; firstname: string | null; carname: string | null;
  classid: number; class: string | null; rankid: number; rank: string | null; partitionid: number;
  imagefile: string | null; carphoto: string | null; note: string | null;
}

const RACER_SQL = 'SELECT racerid, carnumber, lastname, firstname, carname,'
  + ' RegistrationInfo.classid, class, RegistrationInfo.rankid, rank,'
  + ' RegistrationInfo.partitionid, imagefile, carphoto, note'
  + ' FROM RegistrationInfo'
  + ' INNER JOIN Classes ON RegistrationInfo.classid = Classes.classid'
  + ' INNER JOIN Ranks ON RegistrationInfo.rankid = Ranks.rankid';

const text = (s: string | null | undefined): string => s ?? '';

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');

function errorPage(subject: string, err: unknown): string {
  return `<p class='error'>An exception occurred in processing for <b>${escapeHtml(subject)}</b>:`
    + `<br/>&nbsp; <b>${escapeHtml(err instanceof Error ? err.message : String(err))}</b></p>`;
}

/** The racer as documents see it, with smaller copies of photos where there are some. */
function racerFor(row: RacerRow, photos: Photos, ctx: PrintContext): Racer {
  // The fake roster's pictures are SVG files, which can't be printed.
  const photo = (p: string | null): string => (p && !p.endsWith('.svg') ? text(p) : '');
  const smaller = (p: string, repository: 'head' | 'car'): string => {
    if (!p) return p;
    const render = (repository === 'head' ? photos.head() : photos.car()).lookupOrAny('400x400');
    const file = render?.filePath(basename(p));
    if (!file) return p;
    // Hosted, photos are loaded per racer later: whether the smaller copy is there comes from the race's files
    if (photos.files.hosted) return photos.files.exists(file) ? file : p;
    const path = ctx.photoPath(file);
    return typeof path === 'string' && photos.head().fileExists(path) ? file : p;
  };
  const imagefile = photo(row.imagefile);
  const carphoto = photo(row.carphoto);
  return {
    racerid: Number(row.racerid), carnumber: Number(row.carnumber), firstname: text(row.firstname), lastname: text(row.lastname),
    carname: text(row.carname), classid: Number(row.classid), class: text(row.class), rankid: Number(row.rankid),
    rank: text(row.rank), partitionid: Number(row.partitionid),
    imagefile: smaller(imagefile, 'head'), carphoto: smaller(carphoto, 'car'),
    imagefileFullrez: imagefile, carphotoFullrez: carphoto,
    note: row.note === null ? null : text(row.note), barcode: `PWDid${String(row.racerid).padStart(3, '0')}.`,
  };
}

/** Hosted: this racer's photos loaded from the media store before it's drawn. */
async function withPhotos(racer: Racer, ctx: PrintContext): Promise<Racer> {
  await ctx.loadPhotos([racer.imagefile, racer.carphoto, racer.imagefileFullrez, racer.carphotoFullrez]);
  return racer;
}

function walkIn(carnumber: number, partitionid: number): Racer {
  return {
    racerid: 0, carnumber, firstname: '', lastname: '', carname: '', classid: 0, class: '', rankid: 0, rank: '',
    partitionid, imagefile: '', carphoto: '', imagefileFullrez: '', carphotoFullrez: '', note: '',
    barcode: `PWDwi${String(carnumber).padStart(3, '0')}.`,
  };
}

/** The racers to print for: those listed by id, or everyone, then any walk-in blanks. */
async function* racers(ctx: PrintContext, query: URLSearchParams): AsyncGenerator<Racer> {
  const db = ctx.db;
  const tdb = db;
  const photos = await Photos.load(tdb, '');
  const ids = query.get('ids');
  if (ids !== null) {
    if (ids !== '') {
      for (const id of ids.split(',')) {
        const row = await db.one<RacerRow & Record<string, unknown>>(RACER_SQL + ' WHERE racerid = :racerid', { racerid: id });
        if (row) yield await withPhotos(racerFor(row, photos, ctx), ctx);
      }
    }
  } else {
    for (const row of await db.all<RacerRow & Record<string, unknown>>(RACER_SQL + ' ORDER BY lastname, firstname, carnumber')) {
      yield await withPhotos(racerFor(row, photos, ctx), ctx);
    }
  }

  const walkins = query.get('walkins');
  if (walkins === null) return;
  // A few sheets of blanks is plenty; a huge count would tie the server up
  const clamp = (n: number): number => Math.min(MAX_BLANKS, Math.max(0, n));
  let made = 0;
  if (walkins.endsWith('p')) {
    // So many per partition, after each partition's numbers so far
    const count = clamp(Number.parseInt(walkins, 10) || 0);
    let prev = 0;
    for (const partition of await nextCarNumbers(tdb)) {
      const next = Math.max(prev + count, Number(partition['next_carnumber']));
      for (let n = next; n < next + count && made < MAX_BLANKS; ++n, ++made) yield walkIn(n, Number(partition['partitionid']));
      prev = next;
    }
  } else {
    // Numbered after the highest car number, starting a new hundred when
    // numbers go by hundreds. (DerbyNet failed with an error here.)
    const count = clamp(Number.parseInt(walkins, 10) || 0);
    const mult = Number.parseInt(ctx.settings.string('car-numbering', '100+101').split('+')[0] ?? '', 10) || 0;
    const max = Number(await db.value<number>('SELECT COALESCE(MAX(carnumber), 0) AS n FROM RegistrationInfo') ?? 0);
    const next = mult === 0 ? 1 + max : 1 + mult * (1 + Math.trunc(max / mult));
    for (let n = next; n < next + count; ++n) yield walkIn(n, 0);
  }
}

async function* awards(ctx: PrintContext, query: URLSearchParams): AsyncGenerator<Award> {
  const db = ctx.db;
  const ids = (query.get('ids') ?? '').split(',').map((s) => Number.parseInt(s, 10)).filter(Number.isInteger);
  const rows = await db.all<Record<string, unknown>>('SELECT awardid, awardname, awardtype, classid, rankid, racerid'
    + ' FROM Awards INNER JOIN AwardTypes ON Awards.awardtypeid = AwardTypes.awardtypeid'
    + (query.get('ids') ? ` WHERE awardid IN (${ids.map(() => '?').join(',') || 'NULL'})` : '')
    + ' ORDER BY awardid', ids);
  for (const row of rows) {
    const r = await db.one<Record<string, string | number | null>>('SELECT carnumber, lastname, firstname, carname, class, rank'
      + ' FROM RegistrationInfo'
      + ' INNER JOIN Classes ON RegistrationInfo.classid = Classes.classid'
      + ' INNER JOIN Ranks ON RegistrationInfo.rankid = Ranks.rankid'
      + ' WHERE racerid = :racerid', { racerid: Number(row['racerid'] ?? 0) });
    yield {
      awardid: Number(row['awardid']), awardname: text(row['awardname'] as string), awardtype: text(row['awardtype'] as string),
      classid: row['classid'] === null ? null : Number(row['classid']),
      rankid: row['rankid'] === null ? null : Number(row['rankid']), racerid: Number(row['racerid'] ?? 0),
      ...(r && r['firstname'] !== null ? {
        recipient: {
          carnumber: Number(r['carnumber']), firstname: text(r['firstname'] as string), lastname: text(r['lastname'] as string),
          carname: text(r['carname'] as string), class: text(r['class'] as string), rank: text(r['rank'] as string),
        },
      } : {}),
    };
  }
}

function parseOptions(query: URLSearchParams): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(query.get('options') ?? 'null');
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Makes a document of this class from the database. */
export async function renderDocument(ctx: PrintContext, surface: Surface, kind: string, className: string,
  query: URLSearchParams, given?: { awards: Award[] }): Promise<RenderResult> {
  const definition = DOCUMENTS[className];
  if (!definition || definition.kind !== kind) return { notFound: true };
  const options = parseOptions(query);
  const doc = new definition.make(ctx, surface) as PrintableDocument<unknown>;
  doc.setOptions(options);
  try {
    doc.start();
  } catch (err) {
    return { html: errorPage(doc.name, err) };
  }
  if (doc instanceof RacerDocument) {
    for await (const racer of racers(ctx, query)) {
      try {
        await doc.drawOne(racer);
      } catch (err) {
        return { html: errorPage(`${racer.firstname} ${racer.lastname} (${racer.carnumber})`, err) };
      }
    }
  } else if (doc instanceof AwardDocument) {
    for await (const award of given?.awards ?? awards(ctx, query)) {
      try {
        await doc.drawOne(award);
      } catch (err) {
        return { html: errorPage(award.awardname, err) };
      }
    }
  } else {
    try {
      await (doc as ScheduleDocument).draw();
    } catch (err) {
      return { html: errorPage(doc.name, err) };
    }
  }
  return { pdf: await doc.finish() };
}
