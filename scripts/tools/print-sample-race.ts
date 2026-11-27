// A sample race for printing: a few racers (one with a photo, names with
// letters from several languages), awards and a heat schedule; and the
// documents to print from it. Used by the printing tests and by
// scripts/print-samples.ts.

import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { printContext } from '../../apps/server/src/printables/context.ts';
import { renderDocument } from '../../apps/server/src/printables/render.ts';
import type { Surface } from '../../apps/server/src/printables/surface.ts';
import { ensureRace } from '../../apps/server/src/setup/first-run.ts';
import { SqliteDb } from '../../apps/server/src/db/typed-db.ts';

export const website = fileURLToPath(new URL('../../website', import.meta.url));

export const CASES: [kind: string, doc: string, query: Record<string, string>][] = [
  ['racer', 'CarTagsDocument', {}],
  ['racer', 'CheckInCardDocument', { walkins: '2p' }],
  ['racer', 'DriversLicenseBackDocument', {}],
  ['racer', 'DriversLicenseDocument', { options: JSON.stringify({ date_of_issue: 'July 4, 2026' }) }],
  ['racer', 'DriversLicenseDocument', { options: JSON.stringify({ use_photo: false, use_barcode: false, date_of_issue: '2026-03-01' }) }],
  ['racer', 'PitPassDocument', { options: JSON.stringify({ layout: '4-up', unit: 'Pack 153', date: 'May 2, 2026' }) }],
  ['racer', 'PitPassDocument', { options: JSON.stringify({ layout: '4x6', date: '' }) }],
  ['racer', 'CarSticker', { options: JSON.stringify({ sheet: 'plain' }) }],
  ['racer', 'CarSticker', { options: JSON.stringify({ sheet: 'plain-dots' }) }],
  ['racer', 'CarSticker', { options: JSON.stringify({ sheet: 'avery-5195', outline: true, skip: 1 }) }],
  ['racer', 'CarSticker', { options: JSON.stringify({ sheet: 'pup', outline: true }) }],
  ['award', 'SimpleAwardDocument', { options: JSON.stringify({ event_title: 'The 2026 Pinewood Derby', show_number: true }) }],
  ['award', 'TrophyAwardDocument', { options: JSON.stringify({ event_title: 'Pack 153 · Pinewood Derby 2026', date: 'Saturday, May 2, 2026' }) }],
  ['summary', 'ScheduleDocument', {}],
];

/** A race with a few racers (one with a photo, accented names), awards and a heat schedule. */
export function sampleRace(root: string): DatabaseSync {
  const made = ensureRace({ configDir: join(root, 'config'), dataDir: join(root, 'races'), now: new Date(2026, 10, 18) });
  if (!made.created) throw new Error('The sample race already exists');
  const db = new DatabaseSync(made.database);
  // The photos go in the race's photo folders: printing takes photos from nowhere else
  const folder = (key: string): string =>
    (db.prepare('SELECT itemvalue FROM RaceInfo WHERE itemkey = ?').get(key) as { itemvalue: string }).itemvalue;
  const head = join(folder('photo-directory'), 'head.jpg');
  const car = join(folder('car-photo-directory'), 'car.png');
  copyFileSync(join(website, 'print/docs/racer/license-Awana/awana-clubs-logo-color.jpg'), head);
  copyFileSync(join(website, 'print/docs/racer/license/yellow_racing_car.png'), car);
  db.exec(`
    INSERT INTO Partitions (partitionid, name, rankid, sortorder) VALUES (1, 'Lions', 1, 1), (2, 'Bears', 2, 2);
    INSERT INTO Classes (classid, class, sortorder) VALUES (1, 'Lions', 1), (2, 'Bears', 2);
    INSERT INTO Ranks (rankid, rank, classid, sortorder) VALUES (1, 'Lions', 1, 1), (2, 'Bears', 2, 2);
    INSERT INTO RegistrationInfo (racerid, carnumber, carname, lastname, firstname, classid, rankid, partitionid, imagefile, carphoto, note)
    VALUES (1, 101, 'Blue Streak', 'Brontë', 'Zoë', 1, 1, 1, '${head}', '${car}', 'Check axles'),
           (2, 102, NULL, 'O''Neil', 'Seán', 1, 1, 1, NULL, NULL, NULL),
           (3, 201, 'Grizzly', 'Okafor', 'Chidi', 2, 2, 2, NULL, NULL, NULL),
           (4, 202, 'Rocket', 'Ünal', 'Ece', 2, 2, 2, NULL, NULL, NULL),
           (5, 203, 'Złota Strzała', 'Šimek', 'Łukasz', 2, 2, 2, NULL, NULL, NULL),
           (6, 103, 'Rồng Xanh', 'Nguyễn', 'Văn An', 1, 1, 1, NULL, NULL, NULL);
    INSERT INTO Awards (awardid, awardname, awardtypeid, classid, rankid, racerid, sort)
    VALUES (1, 'Best Paint Job', 1, 0, 0, 1, 1), (2, 'Spirit Award', 3, 0, 0, 0, 2), (3, 'Most Creative', 1, 0, 0, 5, 3),
      (4, 'Fastest in Lions', 2, 1, 0, 6, 4), (5, '2nd Fastest in Bears', 2, 2, 0, 4, 5);
    INSERT INTO Rounds (roundid, round, classid, charttype, phase) VALUES (1, 1, 1, 0, 0), (2, 1, 2, 0, 0);
    INSERT INTO Roster (roundid, classid, racerid) VALUES (1, 1, 1), (1, 1, 2), (1, 1, 6), (2, 2, 3), (2, 2, 4), (2, 2, 5);
    INSERT INTO RaceChart (classid, roundid, heat, lane, racerid) VALUES
      (1, 1, 1, 1, 1), (1, 1, 1, 3, 2), (1, 1, 2, 2, 2), (1, 1, 2, 3, 1),
      (1, 1, 1, 2, 6), (1, 1, 2, 1, 6),
      (2, 2, 1, 1, 3), (2, 2, 1, 2, 4), (2, 2, 1, 3, 5), (2, 2, 2, 1, 4), (2, 2, 2, 2, 5), (2, 2, 2, 3, 3);
    UPDATE RaceChart SET finishtime = 2.947 + 0.046 * heat WHERE racerid = 6;
    UPDATE RaceChart SET finishtime = 3.105 - 0.031 * heat WHERE racerid = 4;
    INSERT OR REPLACE INTO RaceInfo (itemkey, itemvalue) VALUES ('lane_count', '3');
    -- The samples show everything: families' phones and family codes on
    INSERT OR REPLACE INTO RaceInfo (itemkey, itemvalue) VALUES ('derbynext-public-phones', '1');
    INSERT OR REPLACE INTO RaceInfo (itemkey, itemvalue) VALUES ('derbynext-family-codes', '1');
  `);
  return db;
}

export async function render(db: DatabaseSync, surface: Surface, kind: string, doc: string, query: Record<string, string>) {
  const ctx = await printContext({
    db: new SqliteDb(db), cwd: website, homedir: null, configDirAsGiven: 'local', timezone: 'America/Los_Angeles',
    readAsset: (p) => { try { return readFileSync(join(website, p)); } catch { return undefined; } },
  });
  return renderDocument(ctx, surface, kind, doc, new URLSearchParams(query));
}

