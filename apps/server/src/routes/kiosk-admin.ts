// Screens (kiosks) and scenes: naming and pairing screens, choosing what
// each shows, and scenes that switch every screen at once.

import { deviceKioskAddress, hostedAccounts, hostedDevices } from '../accounts/race-access.ts';
import type { SessionInfo } from '../app-context.ts';
import { action, field, query, refuse } from '../calls/define.ts';
import { hosted } from '../db/race-db.ts';
import { currentSchema } from '../db/schema.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { allKioskPages, allKiosks, allScenes, applyScene, kioskPage, markKioskForReload, nameKiosk, pairKiosk, sceneList, setKioskPage } from '../domain/kiosks.ts';
import { currentRace } from '../http/race-context.ts';
import { Permission } from '../session/permissions.ts';

const SCREENS = Permission.ControlRace | Permission.SetUp;

async function screensReply(db: TypedDb, settings: Settings, session: SessionInfo) {
  return {
    'current-scene': settings.string('current_scene', ''),
    kiosks: await allKiosks(db),
    'kiosk-pages': allKioskPages(session.cwd, session.configdir_raw),
  };
}

export const kioskAll = query({
  name: 'poll.kiosk.all',
  permission: SCREENS,
  ready: currentSchema,
  input: {},
  run: async ({ db, settings, session }) => await screensReply(db, settings, session),
});

export const kioskReload = action({
  name: 'kiosk.reload',
  permission: SCREENS,
  ready: currentSchema,
  input: { address: field.text() },
  async run({ db }, { address }) {
    await markKioskForReload(db, address);
  },
});

/** What a screen shows (page, and its settings after '#'), its name, or (all) one page on every screen. */
export const kioskAssign = action({
  name: 'kiosk.assign',
  permission: SCREENS,
  ready: currentSchema,
  input: { address: field.textOr(''), page: field.optText(), params: field.optText(), name: field.optText(), all: field.optText() },
  async run({ db, settings, session }, input) {
    const { address } = input;
    if (input.page !== undefined || input.params !== undefined) {
      let page = input.page
        ?? (await db.value<string>('SELECT page FROM Kiosks WHERE address = :address', { address }) ?? '').split('#')[0];
      if (input.params !== undefined) page += '#' + input.params;
      await setKioskPage(db, settings, address, page);
    }
    if (input.name !== undefined) await nameKiosk(db, settings, address, input.name);
    if (input.all !== undefined) await db.run('UPDATE Kiosks SET page = :page', { page: input.all });
    return await screensReply(db, settings, session);
  },
});

/** Names the screen showing this pairing code (supports both local 4-char LAN codes and Hosted /pair codes). */
export const kioskPair = action({
  name: 'kiosk.pair',
  permission: SCREENS,
  ready: currentSchema,
  input: { code: field.text(), name: field.textOr('') },
  async run({ db, settings, session }, input) {
    const paired = await pairKiosk(db, settings, input.code, input.name);
    if (paired.ok) {
      return { name: paired.name, address: paired.address, ...await screensReply(db, settings, session) };
    }
    const race = hosted() ? currentRace() : undefined;
    if (race && session.account) {
      const acc = await hostedAccounts().byEmail(session.account.email);
      if (acc) {
        const hasMain = Number(await db.value<number>("SELECT COUNT(*) FROM Kiosks WHERE name = 'Main'") ?? 0) > 0;
        const devices = hostedDevices();
        const existingDisplays = (await devices.list(race.id!)).filter((d) => d.kind === 'display').length;
        const screenName = input.name.trim().slice(0, 60) || (!hasMain ? 'Main' : `Display ${existingDisplays + 1}`);
        const dev = await devices.pair(race.id!, input.code, 'display', screenName, acc);
        if (dev) {
          const addr = deviceKioskAddress(dev);
          await kioskPage(db, addr);
          await nameKiosk(db, settings, addr, dev.name);
          return { name: dev.name, address: addr, ...await screensReply(db, settings, session) };
        }
      }
    }
    refuse('no-such-code', paired.message);
  },
});

export const sceneListQuery = query({
  name: 'scene.list',
  ready: currentSchema,
  input: {},
  async run({ db, hasPermission }) {
    if (hosted() && !hasPermission(Permission.PresentAwards | Permission.ViewRaceResults)) {
      refuse('notauthorized', 'Not authorized', {}, 403);
    }
    return { scenes: await sceneList(db) };
  },
});

export const sceneAdd = action({
  name: 'scene.add',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { name: field.text() },
  async run({ db }, { name }) {
    if ((await db.value<number>('SELECT COUNT(*) FROM Scenes WHERE name = :name', { name }) ?? 0) > 0) {
      refuse('duplicate-name', `Scene ${name} already exists.`);
    }
    await db.run('INSERT INTO Scenes(name, sortorder) VALUES(:name, 1 + (SELECT COALESCE(MAX(sortorder), 0) FROM Scenes))', { name });
    return { 'scene-id': await db.value<number>('SELECT sceneid FROM Scenes WHERE name = :name', { name }) ?? null };
  },
});

export const sceneDelete = action({
  name: 'scene.delete',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { sceneid: field.id() },
  async run({ db }, { sceneid }) {
    await db.run('DELETE FROM SceneKiosk WHERE sceneid = :sceneid', { sceneid });
    await db.run('DELETE FROM Scenes WHERE sceneid = :sceneid', { sceneid });
  },
});

/** Switches every screen to a scene, by id or name (a negative id: no scene). */
export const sceneApply = action({
  name: 'scene.apply',
  permission: SCREENS,
  ready: currentSchema,
  input: { sceneid: field.optInt(), name: field.optText() },
  async run({ db, settings, session, log }, input) {
    let sceneid: number | '';
    if (input.sceneid !== undefined) sceneid = input.sceneid < 0 ? '' : input.sceneid;
    else if (input.name !== undefined) sceneid = await db.value<number>('SELECT sceneid FROM Scenes WHERE name = :name', { name: input.name }) ?? '';
    else refuse('no-scene', 'No scene specified');
    await applyScene(db, sceneid);
    log(sceneid === '' ? 'Screens left their scene' : `Screens switched to ${await db.value<string>('SELECT name FROM Scenes WHERE sceneid = :sceneid', { sceneid }) ?? 'a scene'}`);
    return await screensReply(db, settings, session);
  },
});

/** What one screen shows in a scene (no page: nothing, the screen keeps what it has). */
export const sceneSetKiosk = action({
  name: 'scene.setkiosk',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { sceneid: field.id(), kiosk_name: field.text(), page: field.textOr(''), params: field.optText() },
  async run({ db }, input) {
    const key = { sceneid: input.sceneid, kiosk_name: input.kiosk_name };
    const prev = await db.value<string>('SELECT page FROM SceneKiosk WHERE sceneid = :sceneid AND kiosk_name = :kiosk_name', key);
    if (input.page !== '' && input.page !== '0') {
      const page = input.page + (input.params !== undefined ? '#' + input.params : '');
      await db.run(
        prev !== undefined
          ? 'UPDATE SceneKiosk SET page = :page WHERE sceneid = :sceneid AND kiosk_name = :kiosk_name'
          : 'INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(:sceneid, :kiosk_name, :page)',
        { ...key, page },
      );
    } else {
      await db.run('DELETE FROM SceneKiosk WHERE sceneid = :sceneid AND kiosk_name = :kiosk_name', key);
    }
    return { 'all-scenes': await allScenes(db) };
  },
});

export const kioskAdminCalls = [
  kioskAll, kioskReload, kioskAssign, kioskPair, sceneListQuery, sceneAdd, sceneDelete, sceneApply, sceneSetKiosk,
] as const;
