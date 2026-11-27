// The standings table and catalog (write_standings_table, class_and_rank_keys,
// standings_catalog), for the standings page and kiosk. Output matches
// DerbyNet's markup; js/standings.js shows and hides rows and columns by the
// classes written here.

import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { escapeHtml } from '../http/html.ts';
import { jsonEncode, jsonEncodeScalar } from '../http/derbynet-json.ts';
import { FULL_NAME, formatFinishTime, mangledName, ordinal } from './racing.ts';
import { stkeyFullField, stkeyQual, stkeyRound, stkeyRoundSubgroup } from './standings.ts';
import type { StandingsOracle } from './standings.ts';

export async function showCarNameInStandings(db: TypedDb): Promise<boolean> {
  return (await db.value<number>("SELECT COUNT(*) FROM RegistrationInfo WHERE carname IS NOT NULL AND carname > ''") ?? 0) > 0;
}

async function headers(oracle: StandingsOracle, db: TypedDb, settings: Settings): Promise<{ markup: string; ncolumns: number }> {
  const l = settings.labels();
  const group = escapeHtml(l.group.singular);
  const subgroup = escapeHtml(l.subgroup.singular);
  let s = "<tr class='headers'><th>Place</th><th>Car Number</th><th>Name</th>";
  let ncolumns = 3;
  if (await showCarNameInStandings(db)) {
    s += '<th>Car Name</th>';
    ++ncolumns;
  }
  if (oracle.useGroups) {
    s += `<th class='col-group'>${group}</th><th class='col-ingroup'>In <span id='per-group-label'>${group}</span></th>`;
    ncolumns += 2;
  }
  if (oracle.useSubgroups) {
    s += `<th class='col-subgroup'>${subgroup}</th><th class='col-insubgroup'>In <span id='per-subgroup-label'>${subgroup}</span></th>`;
    ncolumns += 2;
  }
  if (oracle.hasFullFieldStandings()) {
    s += `<th class='col-insuper'>In ${escapeHtml(l.supergroup.singular)}</th>`;
    ++ncolumns;
  }
  ncolumns += 5;
  s += "<th class='col-inround'>In Round</th><th>Heats</th>";
  s += oracle.usePoints ? `<th>Points (1st = ${settings.laneCount()})</th>` : '<th>Average</th>';
  s += '<th>Best</th><th>Worst</th></tr>\n';
  return { markup: s, ncolumns };
}

async function rows(oracle: StandingsOracle, db: TypedDb, settings: Settings): Promise<string> {
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const showCarName = await showCarNameInStandings(db);
  const timeFormat = settings.string('finish-formatting', '%5.3f');
  let s = '';
  oracle.resultSummary.forEach((row, index) => {
    const roundid = row.roundid;
    const p = row.outcome ?? new Map<string, number | string>();
    const at = (key: string) => (p.has(key) ? String(p.get(key)!) : '');
    // (DerbyNet's data-for-supergroup always comes out empty.)
    s += `<tr data-roundid='${roundid}' data-rankid='${row.rankid}' data-for-supergroup=''${index === 0 ? " data-first='1'" : ''}`;
    s += ' class="' + [...p.keys()].map((k) => k + ' ').join('') + '">';
    s += "<td class='col0'><div class='inround'>" + at(stkeyRound(roundid)) + '</div>';
    if (p.has(stkeyFullField())) s += "<div class='insuper'>" + at(stkeyFullField()) + '</div>';
    for (const [key, place] of p) {
      if (key.startsWith('st-q')) s += `<div class="${key}">${place}</div>`;
    }
    s += '</td>';
    s += `<td>${row.carnumber}</td>`;
    s += '<td>' + escapeHtml(mangledName(row, nameStyle)) + '</td>';
    if (showCarName) s += `<td>${row.carname ?? ''}</td>`;
    if (oracle.useGroups) {
      s += "<td class='col-group'>" + escapeHtml(row.class) + '</td>';
      s += "<td class='col-ingroup'>" + at(stkeyRound(roundid)) + '</td>';
    }
    if (oracle.useSubgroups) {
      s += "<td class='col-subgroup'>" + escapeHtml(row.rank) + '</td>';
      s += "<td class='col-insubgroup'>" + at(stkeyRoundSubgroup(roundid, row.rankid)) + '</td>';
    }
    if (oracle.hasFullFieldStandings()) s += "<td class='col-insuper'>" + at(stkeyFullField()) + '</td>';
    s += "<td class='col-inround'>" + at(stkeyRound(roundid)) + '</td>';
    s += `<td>${row.base}</td>`;
    if (oracle.usePoints) {
      s += `<td>${row.avg ?? ''}</td>`;
      s += `<td>${row.best === null ? '' : (ordinal(row.best) ?? '')}</td>`;
      s += `<td>${row.worst === null ? '' : (ordinal(row.worst) ?? '')}</td>`;
    } else {
      s += `<td>${row.avg === null ? '' : formatFinishTime(timeFormat, row.avg)}</td>`;
      s += `<td>${row.best === null ? '' : formatFinishTime(timeFormat, row.best)}</td>`;
      s += `<td>${row.worst === null ? '' : formatFinishTime(timeFormat, row.worst)}</td>`;
    }
    s += '</tr>\n';
  });
  return s;
}

async function footnotes(oracle: StandingsOracle, db: TypedDb, ncolumns: number): Promise<string> {
  let s = '';
  const note = (cls: string, count: number) => `<tr class='${cls}'><td colspan='${ncolumns}'>`
    + `Results for ${count} ineligible racer${count === 1 ? '' : 's'} not shown</td></tr>`;
  if (oracle.useGroups) {
    for (const row of await db.all<{ roundid: number; classid: number; count: number }>(
      // The latest round of the group or subgroup (SQLite gave whichever row came last)
      'SELECT MAX(roundid) AS roundid, Rounds.classid, COUNT(*) AS count FROM Roster JOIN RegistrationInfo USING (racerid)'
      + ' JOIN Rounds USING (roundid) WHERE passedinspection = 1 AND exclude = 1 GROUP BY Rounds.classid',
    )) {
      s += note(stkeyRound(row.roundid), row.count);
    }
  }
  if (oracle.useSubgroups) {
    for (const row of await db.all<{ roundid: number; rankid: number; count: number }>(
      'SELECT MAX(roundid) AS roundid, rankid, COUNT(*) AS count FROM Roster JOIN RegistrationInfo USING (racerid)'
      + ' JOIN Rounds USING (roundid) WHERE passedinspection = 1 AND exclude = 1 GROUP BY rankid',
    )) {
      s += note(stkeyRoundSubgroup(row.roundid, row.rankid), row.count);
    }
  }
  if (oracle.hasFullFieldStandings()) {
    for (const row of await db.all<{ count: number }>(
      'SELECT COUNT(*) AS count FROM RegistrationInfo WHERE passedinspection = 1 AND exclude = 1',
    )) {
      s += note(stkeyFullField(), row.count);
    }
  }
  return s;
}

/** write_standings_table(): header row, a row per result, and notes about ineligible racers. */
export async function standingsTable(oracle: StandingsOracle, db: TypedDb, settings: Settings): Promise<string> {
  const h = await headers(oracle, db, settings);
  return h.markup + await rows(oracle, db, settings) + await footnotes(oracle, db, h.ncolumns);
}

/** json_encode of a PHP array keyed by ids: a list when the keys are 0..n-1, an object otherwise. */
export function idMapJson(entries: [number | string, string | null][]): string {
  if (entries.every(([k], i) => String(k) === String(i))) {
    return '[' + entries.map(([, v]) => jsonEncodeScalar(v)).join(',') + ']';
  }
  return '{' + entries.map(([k, v]) => jsonEncode(String(k)) + ':' + jsonEncodeScalar(v)).join(',') + '}';
}

/** class_and_rank_keys(), as the JSON the page embeds: [classid -> key, rankid -> key] */
export function classAndRankKeysJson(oracle: StandingsOracle): [string, string] {
  return [
    idMapJson(oracle.classseq.map((c) => [c, oracle.classKey(c)])),
    idMapJson(oracle.rankseq.map((r) => [r, oracle.rankKey(r)])),
  ];
}

export interface CatalogEntry {
  name: string;
  key: string;
  presentation: string;
}

/** standings_catalog() as the JSON the page embeds. */
export function standingsCatalogJson(oracle: StandingsOracle, settings: Settings): string {
  return '[' + standingsCatalog(oracle, settings).map((e) =>
    `{"name":${jsonEncode(e.name)},"key":${jsonEncode(e.key)},"presentation":${jsonEncode(e.presentation)}}`).join(',') + ']';
}

/** standings_catalog(): the standings a viewer can pick. */
export function standingsCatalog(oracle: StandingsOracle, settings: Settings): CatalogEntry[] {
  const l = settings.labels();
  const catalog: CatalogEntry[] = [];
  if (oracle.hasFullFieldStandings()) {
    catalog.push({ name: l.supergroup.singular, key: stkeyFullField(), presentation: 'ff' });
  }
  let rankIndex = 0;
  for (const classid of oracle.classseq) {
    const cl = oracle.classDetails.get(String(classid))!;
    const className = cl.class ?? '';
    if (cl.rounds.length > 0) {
      const rounds = [...cl.rounds];
      let scoring: number | null = null;
      do {
        const sr = rounds.shift();
        scoring = sr ? sr.roundid : null;
      } while (scoring !== null && oracle.unfinished.has(String(scoring)));
      if (scoring === null) continue;
      if (oracle.useGroups) catalog.push({ name: className, key: stkeyRound(scoring), presentation: 'class' });
      for (; rankIndex < oracle.rankseq.length; ++rankIndex) {
        const rank = oracle.ranks.get(String(oracle.rankseq[rankIndex]))!;
        if (rank.classid !== classid) break;
        if (oracle.useSubgroups) {
          catalog.push({
            name: `${className} / ${rank.rank}`,
            key: stkeyRoundSubgroup(scoring, rank.rankid),
            presentation: 'subgroup',
          });
        }
      }
      for (const round of rounds) {
        const roundName = oracle.useGroups ? `${className}, Round ${round.round}` : `Round ${round.round}`;
        catalog.push({ name: roundName, key: stkeyRound(round.roundid), presentation: 'round' });
        if (oracle.useSubgroups) {
          for (const rankid of oracle.rankseq) {
            const rank = oracle.ranks.get(String(rankid))!;
            if (rank.classid === classid) {
              catalog.push({
                name: `${roundName} / ${rank.rank}`,
                key: stkeyRoundSubgroup(round.roundid, rank.rankid),
                presentation: 'round-subgroup',
              });
            }
          }
        }
      }
      if (cl.constituents.length > 0) {
        catalog.push({ name: `${className} Qualifying Rounds`, key: stkeyQual(classid), presentation: 'qual' });
      }
    } else {
      catalog.push({ name: className, key: stkeyQual(classid), presentation: 'qual' });
    }
  }
  return catalog;
}

/** standings_choices_for_scenes(): what a scene's standings kiosk can show (no finished rounds needed). */
export function standingsChoicesForScenes(
  oracle: StandingsOracle,
  settings: Settings,
): { name: string; value: Record<string, string | number> }[] {
  const choices: { name: string; value: Record<string, string | number> }[] = [];
  if (oracle.hasFullFieldStandings()) {
    choices.push({ name: settings.labels().supergroup.singular, value: { key: stkeyFullField() } });
  }
  let rankIndex = 0;
  for (const classid of oracle.classseq) {
    const className = oracle.classDetails.get(String(classid))!.class ?? '';
    if (oracle.useGroups) choices.push({ name: className, value: { classid } });
    if (oracle.useSubgroups) {
      for (; rankIndex < oracle.rankseq.length; ++rankIndex) {
        const rank = oracle.ranks.get(String(oracle.rankseq[rankIndex]))!;
        if (rank.classid !== classid) break;
        choices.push({ name: `${className} / ${rank.rank}`, value: { rankid: rank.rankid } });
      }
    }
  }
  return choices;
}
