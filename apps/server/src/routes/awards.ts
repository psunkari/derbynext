// Awards: the list, making and changing them, choosing winners, importing
// them from a spreadsheet, and presenting them.

import { racerName } from '../domain/race-events.ts';
import { action, field, query, refuse } from '../calls/define.ts';
import { hosted } from '../db/race-db.ts';
import { currentSchema } from '../db/schema.ts';
import type { Settings } from '../db/settings.ts';
import type { SqlValue, TypedDb } from '../db/typed-db.ts';
import { addSpeedAwards, aggregateConstituentsTc, jsonOutAwards, nthFastest, type SpeedAward } from '../domain/awards.ts';
import { aggregateClasses, useSubgroups } from '../domain/groups.ts';
import { Photos, RENDER_CROPPED } from '../domain/photos.ts';
import { recordAction, substrBytes, toIntOrZero, trimWhitespace } from '../domain/racers.ts';
import { FULL_NAME, mangledName } from '../domain/racing.ts';
import { JsonFloat } from '../http/wire-json.ts';
import { Permission } from '../session/permissions.ts';

const BALLOTID = 1;
const COLUMN_WIDTH = 75;

async function setBallotDepth(db: TypedDb, awardid: number | string, depth: number): Promise<void> {
  await db.run('DELETE FROM BallotAwards WHERE awardid = :awardid AND ballotid = :ballotid', { awardid, ballotid: BALLOTID });
  if (depth > 0) {
    await db.run('INSERT INTO BallotAwards(ballotid, awardid, depth) VALUES(:ballotid, :awardid, :ballot_depth)', {
      ballotid: BALLOTID,
      awardid,
      ballot_depth: depth,
    });
  } else {
    await db.run('DELETE FROM Votes WHERE awardid = :awardid', { awardid });
  }
}

const RECIPIENT_COLUMNS = 'firstname, lastname, carnumber, carname, class, rank, imagefile, carphoto';

const MAX_NON_ADHOC_SORT = "SELECT MAX(sort) FROM Awards WHERE awardtypeid <> (SELECT awardtypeid FROM AwardTypes"
  + "                       WHERE awardtype = 'Ad Hoc')";

const AD_HOC_TYPE = "(SELECT awardtypeid FROM AwardTypes WHERE awardtype = 'Ad Hoc')";

interface RecipientRow extends Record<string, unknown> {
  awardname: string;
  firstname: string;
  lastname: string;
  carnumber: number;
  carname: string | null;
  class: string;
  rank: string;
  imagefile: string | null;
  carphoto: string | null;
  racerid: number;
}

/**
 * The award being presented (award.current): its name, the recipient and their
 * photos, and whether it's revealed yet; undefined when none is chosen.
 */
export async function currentAward(db: TypedDb, settings: Settings, cwd: string,
  onUnrecognized: () => void = () => {}): Promise<Record<string, unknown> | undefined> {
  let key = settings.string('current_award_key', '');
  const subgroups = useSubgroups(settings);
  const reveal = settings.boolean('reveal_current_award');
  const nameStyle = settings.integer('name-style', FULL_NAME);
  const keys = key.split('-');
  let row: RecipientRow | undefined;
  if (keys.length >= 2) {
    if (keys[0] === 'award') {
      row = await db.one<RecipientRow>(
        `SELECT Awards.racerid, awardname, ${RECIPIENT_COLUMNS}`
        + ' FROM ((Awards INNER JOIN RegistrationInfo ON Awards.racerid = RegistrationInfo.racerid)'
        + ' INNER JOIN Classes ON Classes.classid = RegistrationInfo.classid)'
        + ' INNER JOIN Ranks ON Ranks.rankid = RegistrationInfo.rankid'
        + ' WHERE awardid = :awardid',
        { awardid: keys[1] },
      );
    } else if (keys[0] === 'speed') {
      let placeStr = keys[1];
      let placeIndex = 0;
      const last = placeStr[placeStr.length - 1];
      if (last >= 'a' && last <= 'z') {
        placeIndex = last.charCodeAt(0) - 97;
        placeStr = placeStr.slice(0, -1);
      }
      const place = toIntOrZero(placeStr);
      const awards: SpeedAward[] = [];
      await addSpeedAwards(db, awards);
      let rankid: number | null = null;
      let classid: number | null = null;
      let awardname: string;
      if (keys.length === 4) {
        rankid = toIntOrZero(keys[3]);
        awardname = nthFastest(place, await db.value<string>('SELECT rank FROM Ranks WHERE rankid = :rankid', { rankid }) ?? '');
      } else if (keys.length === 3) {
        classid = toIntOrZero(keys[2]);
        if (classid !== settings.integer('full-field-calc', 0)) {
          awardname = nthFastest(place, await db.value<string>('SELECT class FROM Classes WHERE classid = :classid', { classid }) ?? '');
        } else {
          key = `speed-${place}`;
          awardname = nthFastest(place, settings.labels().supergroup.singular);
        }
      } else {
        awardname = nthFastest(place, settings.labels().supergroup.singular);
      }
      let racerid: number | null = null;
      for (const award of awards) {
        if (award.place !== place) continue;
        const match = rankid !== null ? award.rankid === rankid : classid !== null ? award.classid === classid : true;
        if (match) {
          if (placeIndex === 0) { racerid = award.racerid; break; }
          --placeIndex;
        }
      }
      if (racerid !== null && racerid > 0) {
        row = await db.one<RecipientRow>(
          `SELECT racerid, :awardname AS awardname, ${RECIPIENT_COLUMNS}`
          + ' FROM (RegistrationInfo INNER JOIN Classes ON Classes.classid = RegistrationInfo.classid)'
          + ' INNER JOIN Ranks ON Ranks.rankid = RegistrationInfo.rankid'
          + ' WHERE racerid = :racerid',
          { racerid, awardname },
        );
      }
    } else {
      onUnrecognized();
    }
  }
  if (row) {
    const award: Record<string, unknown> = {
      key,
      awardname: row.awardname,
      reveal,
      carnumber: row.carnumber,
      carname: row.carname,
      recipient: mangledName(row, nameStyle),
    };
    if (subgroups) award.subgroup = row.rank ?? null;
    const photos = await Photos.load(db, cwd);
    if (row.imagefile && row.imagefile !== '0') award.headphoto = photos.head().lookupOrAny(RENDER_CROPPED)!.urlForRow(row);
    if (row.carphoto && row.carphoto !== '0') award.carphoto = photos.car().lookupOrAny(RENDER_CROPPED)!.urlForRow(row);
    return award;
  }
  return undefined;
}

/** Every award, with the speed awards and groups the pages show beside them. */
async function awardsReply(db: TypedDb, includeAdHoc: boolean): Promise<Record<string, unknown>> {
  const reply: Record<string, unknown> = {};
  await jsonOutAwards(db, (k, v) => { reply[k] = v; }, includeAdHoc);
  return reply;
}

/** Those who see awards before they're presented. */
const SEES_AWARDS = Permission.ViewAwards | Permission.Judging | Permission.EditAwards | Permission.PresentAwards;

export const awardList = query({
  name: 'award.list',
  permission: SEES_AWARDS,
  ready: currentSchema,
  input: { adhoc: field.bool(true) },
  run: async ({ db }, { adhoc }) => await awardsReply(db, adhoc),
});

/** Gives a racer a one-off award (or, with no name, takes it away). */
export const awardAdhoc = action({
  name: 'award.adhoc',
  permission: Permission.Judging,
  ready: currentSchema,
  input: { racerid: field.id(), awardname: field.textOr('') },
  async run({ db }, { racerid, awardname }) {
    await db.run(`DELETE FROM Awards WHERE awardtypeid = ${AD_HOC_TYPE} AND racerid = :racerid`, { racerid });
    if (awardname.trim() !== '') {
      const row = await db.one<{ classid: number; rankid: number }>('SELECT classid, rankid FROM RegistrationInfo WHERE racerid = :racerid', { racerid });
      await db.run(
        'INSERT INTO Awards(awardname, awardtypeid, racerid, classid, rankid, sort)'
        + ` VALUES(:awardname, ${AD_HOC_TYPE}, :racerid, :classid, :rankid, 999)`,
        { racerid, classid: row?.classid ?? null, rankid: row?.rankid ?? null, awardname },
      );
    }
    return await awardsReply(db, true);
  },
});

/** Which group's speed awards count as the whole pack's. */
export const awardCalcRule = action({
  name: 'award.calc-rule',
  permission: Permission.PresentAwards,
  ready: currentSchema,
  input: { 'full-field-calc': field.int(0) },
  async run({ settings }, input) {
    await settings.set('full-field-calc', input['full-field-calc']);
  },
});

export const awardDelete = action({
  name: 'award.delete',
  permission: Permission.EditAwards,
  ready: currentSchema,
  input: { awardid: field.id() },
  async run({ db, log }, { awardid }) {
    log(`Removed award ${await db.value<string>('SELECT awardname FROM Awards WHERE awardid = :awardid', { awardid }) ?? awardid}`);
    await db.run('DELETE FROM Awards WHERE awardid = :awardid', { awardid });
    await recordAction(db, { action: 'award.*delete', awardid });
    return await awardsReply(db, false);
  },
});

/** The new order: awardid_<position>=<awardid> for each award. */
export const awardOrder = action({
  name: 'award.order',
  permission: Permission.EditAwards,
  ready: currentSchema,
  input: {},
  async run({ db, raw }) {
    for (const [key, val] of raw) {
      const sort = /^awardid_(\d+)$/.exec(key)?.[1];
      if (sort === undefined) continue;
      await db.run('UPDATE Awards SET sort = :sort WHERE awardid = :awardid', { sort: Number(sort), awardid: toIntOrZero(val) });
    }
    return await awardsReply(db, false);
  },
});

/** Puts an award on the screens (key), or reveals its winner. */
export const awardPresent = action({
  name: 'award.present',
  permission: Permission.PresentAwards,
  ready: currentSchema,
  input: { key: field.optText(), reveal: field.json<boolean | number>() },
  async run({ settings }, { key, reveal }) {
    if (key === undefined && reveal === undefined) refuse('missing-input', 'Say which award, or whether to reveal it.');
    if (key !== undefined) await settings.set('current_award_key', key);
    if (reveal !== undefined) await settings.set('reveal_current_award', reveal ? 1 : 0);
  },
});

/** The "Exclusively By Scout" award, ticked at check-in. */
export const awardXbs = action({
  name: 'award.xbs',
  permission: Permission.CheckInRacers,
  ready: currentSchema,
  input: { racer: field.id(), value: field.bool(false) },
  async run({ db, settings }, { racer, value }) {
    const award = settings.string('xbs-award', 'Exclusively By Scout');
    if (value) {
      await db.run('INSERT INTO Awards(awardname, awardtypeid, racerid) VALUES(:award, 3, :racerid)', { award, racerid: racer });
    } else {
      await db.run('DELETE FROM Awards WHERE racerid = :racerid AND awardname = :award', { award, racerid: racer });
    }
  },
});

/** Makes an award (awardid "new") or changes the fields sent. class_and_rank is "classid" or "classid,rankid". */
export const awardEdit = action({
  name: 'award.edit',
  permission: Permission.EditAwards,
  ready: currentSchema,
  input: {
    awardid: field.text(),
    name: field.optText(),
    awardtypeid: field.optInt(),
    class_and_rank: field.optText(),
    sort: field.optInt(),
    ballot_depth: field.optInt(),
  },
  async run({ db, log }, input) {
    const isNew = input.awardid === 'new';
    let awardid: number | undefined = isNew ? undefined : toIntOrZero(input.awardid);
    if (!isNew && !/^\d+$/.test(input.awardid)) refuse('bad-input', 'awardid should be an award\'s id or "new"');
    const [classid, rankid] = (input.class_and_rank ?? '').split(',').map((v) => (v === '' ? undefined : toIntOrZero(v)));
    if (isNew) {
      if (input.name === undefined || input.awardtypeid === undefined) refuse('missing-input', 'A new award needs a name and a type.');
      const sort = input.sort ?? 1 + (await db.value<number>(MAX_NON_ADHOC_SORT) || 1);
      awardid = await db.value<number>(
        'INSERT INTO Awards(awardname, awardtypeid, classid, rankid, sort) VALUES(:awardname, :awardtypeid, :classid, :rankid, :sort)'
        + ' RETURNING awardid',
        { awardname: input.name, awardtypeid: input.awardtypeid, classid: classid ?? null, rankid: rankid ?? null, sort },
      );
      log(`Added award ${input.name}`);
    } else {
      const sets: string[] = [];
      const params: Record<string, SqlValue> = { awardid: awardid! };
      if (input.name !== undefined) { sets.push('awardname = :awardname'); params.awardname = input.name; }
      if (input.awardtypeid !== undefined) { sets.push('awardtypeid = :awardtypeid'); params.awardtypeid = input.awardtypeid; }
      if (input.class_and_rank !== undefined) {
        sets.push('classid = :classid'); params.classid = classid ?? null;
        if (rankid !== undefined) { sets.push('rankid = :rankid'); params.rankid = rankid; }
      }
      if (input.sort !== undefined) { sets.push('sort = :sort'); params.sort = input.sort; }
      if (sets.length) await db.run(`UPDATE Awards SET ${sets.join(', ')} WHERE awardid = :awardid`, params);
    }
    if (input.ballot_depth !== undefined && awardid !== undefined) await setBallotDepth(db, awardid, input.ballot_depth);
    return await awardsReply(db, false);
  },
});

/** Gives an award to a racer (racerid 0 takes it back), if the racer can have it. */
export const awardWinner = action({
  name: 'award.winner',
  permission: Permission.Judging,
  ready: currentSchema,
  input: { awardid: field.id(), racerid: field.int(0) },
  async run({ db, log }, { awardid, racerid }) {
    if (racerid !== 0) {
      const award = await db.one<{ classid: number | null; rankid: number | null }>('SELECT classid, rankid FROM Awards WHERE awardid = :awardid', { awardid });
      const racer = await db.one<{ classid: number; rankid: number; exclude: number }>(
        'SELECT classid, rankid, exclude FROM RegistrationInfo WHERE racerid = :racerid', { racerid },
      );
      if (!award) refuse('no-such-award', 'Award not found');
      if (!racer) refuse('no-such-racer', 'Racer not found');
      let awardClassid = award.classid;
      let awardRankid = award.rankid;
      if (awardClassid !== null && awardClassid !== 0) {
        const agg = await aggregateClasses(db);
        const cl = agg.find((c) => c.classid === awardClassid);
        if (cl) {
          const tc = aggregateConstituentsTc(agg).get(String(cl.classid))!;
          if (tc.includes(String(racer.classid))) awardClassid = 0;
          awardRankid = cl.rankids.length === 0 || cl.rankids.includes(String(racer.rankid)) ? 0 : -1;
        }
      }
      if (racer.exclude) refuse('ineligible', 'Racer not eligible for awards');
      if (awardClassid !== null && awardClassid !== 0 && awardClassid !== racer.classid) refuse('wrong-class', 'Award is for a different class');
      if (awardRankid !== null && awardRankid !== 0 && awardRankid !== racer.rankid) refuse('wrong-subgroup', 'Award is for a different subgroup');
    }
    await db.run('UPDATE Awards SET racerid = :racerid WHERE awardid = :awardid', { awardid, racerid });
    const award = await db.value<string>('SELECT awardname FROM Awards WHERE awardid = :awardid', { awardid }) ?? 'an award';
    log(racerid ? `Gave ${award} to ${await racerName(db, racerid)}` : `Took back ${award}`);
    return await awardsReply(db, true);
  },
});

/** One award from an imported spreadsheet row. */
export const awardImport = action({
  name: 'award.import',
  permission: Permission.SetUp,
  ready: async (db) => await currentSchema(db) && (await db.value<number>('SELECT COUNT(*) FROM AwardTypes') ?? 0) > 0,
  input: {
    awardname: field.text(),
    awardtype: field.text(),
    classname: field.textOr(''),
    subgroup: field.textOr(''),
    sort: field.optNumber(),
    racerid: field.optInt(),
    carnumber: field.optText(),
  },
  async run({ db, settings }, input) {
    const awardname = trimWhitespace(input.awardname);
    if (awardname.length === 0) refuse('emptyaward', "Award name can't be empty");
    const awardtypeid = await db.value<number>('SELECT awardtypeid FROM AwardTypes WHERE awardtype = :awardtype', { awardtype: input.awardtype });
    if (awardtypeid === undefined) {
      const types = (await db.all<{ awardtype: string }>('SELECT awardtype FROM AwardTypes ORDER BY awardtype')).map((r) => r.awardtype);
      refuse('unknownawardtype', `Unrecognized award type. Award type must be one of: ${types.join(', ')}`);
    }
    let classid = 0;
    const classname = substrBytes(trimWhitespace(input.classname), COLUMN_WIDTH);
    if (classname.length > 0) {
      const found = await db.value<number>('SELECT classid FROM Classes WHERE class = :classname', { classname });
      if (found === undefined) refuse('unknownclass', 'Unrecognized class');
      classid = found;
    }
    let rankid = 0;
    const rankname = substrBytes(trimWhitespace(input.subgroup), COLUMN_WIDTH);
    if (rankname.length > 0) {
      const rank = await db.one<{ rankid: number; classid: number }>('SELECT rankid, classid FROM Ranks WHERE rank = :rankname', { rankname });
      if (!rank) refuse('unknownrank', 'Unrecognized rank');
      rankid = rank.rankid;
      if (classid === 0) classid = rank.classid;
      else if (classid !== rank.classid) refuse('wrongclass', `Subgroup not in this ${settings.labels().group.singular.toLowerCase()}`);
    }
    const sort = input.sort ?? ((await db.value<number>('SELECT COUNT(*) FROM Awards') ?? 0) > 0 ? await db.value<number>(MAX_NON_ADHOC_SORT) ?? 0 : 0);
    let racerid = input.racerid ?? 0;
    if (input.racerid === undefined && input.carnumber !== undefined) {
      const found = await db.all<{ racerid: number }>('SELECT racerid FROM RegistrationInfo WHERE carnumber = :carnumber', { carnumber: input.carnumber });
      if (found.length === 0) refuse('unknowncarnumber', 'Unknown car number');
      if (found.length > 1) refuse('ambiguouscarnumber', 'Ambiguous car number');
      racerid = found[0].racerid;
    }
    await db.run(
      'INSERT INTO Awards(awardname, awardtypeid, classid, rankid, racerid, sort)'
      + ' VALUES(:awardname, :awardtypeid, :classid, :rankid, :racerid, :sort)',
      { awardname, awardtypeid, classid, rankid, racerid, sort },
    );
  },
});

/** The award on the screens now, its winner included once revealed (or for those presenting). */
export const awardCurrent = query({
  name: 'award.current',
  ready: currentSchema,
  input: {},
  async run({ db, settings, session, hasPermission }) {
    if (hosted() && !hasPermission(Permission.PresentAwards | Permission.ViewRaceResults)) {
      refuse('notauthorized', 'Not authorized', {}, 403);
    }
    const started = performance.now();
    let unrecognized = false;
    const award = await currentAward(db, settings, session.cwd, () => { unrecognized = true; });
    if (unrecognized) refuse('unrecognized-award-code', 'Unrecognized award code');
    if (!award) return {};
    if (!award.reveal && !hasPermission(SEES_AWARDS)) {
      for (const k of ['recipient', 'carnumber', 'carname', 'subgroup', 'headphoto', 'carphoto']) delete award[k];
    }
    award.duration = new JsonFloat((performance.now() - started) / 1000);
    return { current: award };
  },
});

export const awardCalls = [
  awardList, awardAdhoc, awardCalcRule, awardDelete, awardOrder, awardPresent,
  awardXbs, awardEdit, awardWinner, awardImport, awardCurrent,
] as const;
