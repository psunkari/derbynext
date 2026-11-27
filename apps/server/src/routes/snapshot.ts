// Port of query.snapshot.get: the database export, a JSON dump of every
// table, optionally with racer and car photos as hex (DerbyNet wrapped the
// same JSON in XML). It holds everything, families' details included, so it
// takes the Set Up permission, the same as restoring one.

import { raceKey, type AppContext } from '../app-context.ts';
import { currentSchema, NO_RACE, notReadyMessage, tableExists } from '../db/schema.ts';
import { SqliteDb, TypedDb } from '../db/typed-db.ts';
import { raceDb } from '../db/race-db.ts';
import { Permission } from '../session/permissions.ts';
import { Photos, RENDER_CROPPED, RENDER_ORIGINAL, type PhotoRepository } from '../domain/photos.ts';
import { jsonEncode, jsonEncodeScalar } from '../http/derbynet-json.ts';
import type { CallHandler, CallReply, Registry } from '../calls.ts';

export const SCHEMA: [string, string[]][] = [
  ['Classes', ['classid', 'class', 'sortorder', 'constituents', 'durable', 'rankids']],
  ['Ranks', ['rankid', 'rank', 'classid', 'sortorder']],
  ['RegistrationInfo', ['racerid', 'carnumber', 'carname', 'lastname', 'firstname', 'classid', 'rankid',
    'passedinspection', 'imagefile', 'exclude', 'carphoto', 'partitionid']],
  ['Rounds', ['roundid', 'round', 'classid', 'charttype', 'phase']],
  ['AwardTypes', ['awardtypeid', 'awardtype']],
  ['Awards', ['awardid', 'awardname', 'awardtypeid', 'classid', 'rankid', 'racerid', 'sort']],
  ['Roster', ['rosterid', 'roundid', 'classid', 'racerid', 'finalist', 'grandfinalist']],
  ['RaceChart', ['resultid', 'classid', 'roundid', 'heat', 'lane', 'racerid', 'chartnumber', 'finishtime', 'finishplace',
    'points', 'completed', 'ignoretime', 'masterheat']],
  ['RaceInfo', ['raceinfoid', 'itemkey', 'itemvalue']],
  ['SceneKiosk', ['scenekioskid', 'sceneid', 'kiosk_name', 'page']],
  ['Scenes', ['sceneid', 'name', 'sortorder']],
  ['Playlist', ['queueid', 'seq', 'classid', 'round', 'bucket_limit', 'bucketed', 'n_times_per_lane',
    'sceneid_at_finish', 'continue_racing']],
  ['BallotAwards', ['ballotid', 'awardid', 'depth']],
  ['Voters', ['voterid', 'ballotid', 'when_cast', 'ip_addr', 'identifier']],
  ['Votes', ['voteid', 'awardid', 'racerid', 'voterid']],
  ['Partitions', ['partitionid', 'name', 'rankid', 'sortorder']],
  ['ConstituentClasses', ['antecedent', 'dependent']],
  ['Events', ['seq', 'tstamp', 'action', 'racerid', 'classid', 'rankid', 'roundid', 'heat', 'other', 'finishid']],
  ['EventLaneDetails', ['tresultid', 'finishid', 'lane', 'finishtime', 'finishplace', 'completed']],
];

function firstByte(s: string | number | null | undefined): string | null {
  const str = s === null || s === undefined ? '' : String(s);
  const b = Buffer.from(str, 'utf8');
  if (b.length === 0) return '';
  return b[0] < 0x80 ? String.fromCharCode(b[0]) : null;
}

async function readOrFalse(repo: PhotoRepository, path: string): Promise<Buffer | false> {
  return await repo.files.read(repo.absolute(path)) ?? false;
}

async function exportOnePhoto(row: Record<string, unknown>, repo: PhotoRepository): Promise<string> {
  const file = row[repo.columnName];
  if (file === null || file === undefined || file === '' || file === '0' || file === 0) return '';
  const filePath = String(file);
  const basename = filePath.slice(filePath.lastIndexOf('/') + 1);
  let s = `,\n  "${repo.columnName}": {\n    "basename": "${basename}"`;
  if (filePath === repo.lookup(RENDER_CROPPED)!.filePath(basename)) {
    const original = await readOrFalse(repo, repo.lookup(RENDER_ORIGINAL)!.filePath(basename));
    if (original !== false && original.length > 0 && original.toString('latin1') !== '0') {
      s += `,\n    "original": "${original.toString('hex')}"`;
    }
  }
  const displayed = await readOrFalse(repo, filePath);
  if (displayed !== false && displayed.length > 0 && displayed.toString('latin1') !== '0') {
    s += `,\n    "displayed": "${displayed.toString('hex')}"}`;
  }
  return s;
}

export async function buildSnapshot(db: TypedDb, cwd: string, clean: boolean, photos: boolean): Promise<string> {
  if (db instanceof SqliteDb) await db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const parts: string[] = ['[\n'];
  for (const [t, [table, columns]] of SCHEMA.entries()) {
    if (t > 0) parts.push(',\n');
    parts.push(` {"table": "${table}",\n`);
    parts.push(`  "high-water": ${await db.value<number>(`SELECT MAX(${columns[0]}) FROM ${table}`) ?? 0},\n`);
    parts.push('  "rows": [\n');
    let expecting = 1;
    const missed: number[] = [];
    for (const [r, row] of (await db.all<Record<string, unknown>>(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${columns[0]}`)).entries()) {
      const values = new Map<string, string>();
      for (const c of columns) values.set(c, jsonEncodeScalar(row[c]));
      if (clean) {
        if (row.firstname !== null && row.firstname !== undefined) {
          const f = firstByte(row.firstname as string | number);
          values.set('firstname', f === null ? '' : jsonEncode(f));
        }
        if (row.lastname !== null && row.lastname !== undefined) {
          const f = firstByte(row.lastname as string | number);
          values.set('lastname', f === null ? '' : jsonEncode(`${f}-${String(row.racerid ?? '')}`));
        }
      }
      if (r > 0) parts.push(',\n');
      const key = Number(row[columns[0]] ?? 0);
      while (expecting < key) {
        missed.push(expecting);
        ++expecting;
      }
      parts.push('    {\n' + columns.map((c) => `     "${c}": ${values.get(c)}`).join(',\n') + '}');
      ++expecting;
    }
    parts.push('],\n');
    parts.push(`  "missing": ${JSON.stringify(missed)}\n`);
    parts.push('}');
  }
  if (photos) {
    const p = await Photos.load(db, cwd);
    for (const row of await db.all<{ racerid: number; imagefile: string | null; carphoto: string | null }>(
      "SELECT racerid, imagefile, carphoto FROM RegistrationInfo WHERE (imagefile IS NOT NULL AND imagefile <> '')"
      + "    OR (carphoto IS NOT NULL AND carphoto <> '') ORDER BY racerid",
    )) {
      parts.push(`,\n {"racerid": ${row.racerid}` + await exportOnePhoto(row, p.head()) + await exportOnePhoto(row, p.car()) + '}');
    }
  }
  parts.push(']\n');
  return parts.join('');
}

export function registerSnapshot(registry: Registry, app: AppContext): void {
  // The snapshot is a JSON file (DerbyNet wrapped the same JSON in XML)
  const handler: CallHandler = async ({ req }): Promise<CallReply | null> => {
    const { info, setCookies } = await app.session(req);
    const dbPath = raceKey(info.connection);
    if (!info.configured || !dbPath) return { ok: false, ...NO_RACE, values: {}, setCookies };
    if ((info.permissions & Permission.SetUp) === 0) {
      return { ok: false, code: 'notauthorized', message: 'Not authorized -- please see race coordinator', values: {}, setCookies };
    }
    const db = await raceDb(dbPath);
    if (!await currentSchema(db) || !(await Promise.all(SCHEMA.map(([table]) => tableExists(db, table)))).every(Boolean)) {
      return { ok: false, ...await notReadyMessage(db), values: {}, setCookies };
    }
    const get = new URL(req.url ?? '/', 'http://x').searchParams;
    const day = new Date().toISOString().slice(0, 10);
    return {
      file: {
        contentType: 'application/json; charset=utf-8',
        body: await buildSnapshot(db, info.cwd, get.has('clean'), get.has('photos')),
        filename: `derbynext-snapshot-${day}.json`,
      },
      setCookies,
    };
  };
  registry.register('query', 'snapshot.get', handler);
}
