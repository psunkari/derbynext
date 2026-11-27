// Kiosk screens and scenes: looking up or registering a kiosk's page,
// applying scenes, and listing available .kiosk pages.

import { readdirSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { crc32 } from 'node:zlib';
import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { websiteFiles } from '../http/static-files.ts';

const IDENTIFY_PAGE = `kiosks${sep}identify.kiosk`;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export interface KioskPageResult {
  page: string;
  name?: string;
  parameters: string;
  reload: boolean;
}

export interface KioskSummary {
  name: string;
  address: string;
  madlib: string;
  last_contact: number;
  page: string;
  reload: boolean;
  age: number;
  parameters: null;
}

export interface SceneKioskEntry {
  kiosk_name: string;
  page: string;
  parameters: string;
}

export interface SceneRecord {
  sceneid: number;
  name: string;
  kiosks: SceneKioskEntry[];
}

export interface SceneListRecord {
  name: string;
  kiosks: SceneKioskEntry[];
}

/** Set every kiosk named in the scene to the scene's page. */
export async function applyScene(db: TypedDb, sceneid: number | string): Promise<void> {
  const settings = await Settings.load(db);
  await settings.set('current_scene', sceneid);
  for (const row of await db.all<{ kiosk_name: string; page: string }>(
    "SELECT kiosk_name, page FROM SceneKiosk WHERE sceneid = :sceneid AND PAGE <> ''",
    { sceneid },
  )) {
    await db.run('UPDATE Kiosks SET page = :page WHERE name = :name', { name: row.kiosk_name, page: row.page });
  }
}

/** Shows a page on one kiosk; the screens no longer match a scene after that. */
export async function setKioskPage(db: TypedDb, settings: Settings, address: string | null, page: string): Promise<void> {
  await db.run('UPDATE Kiosks SET page = :page WHERE address = :address', { page, address });
  await settings.set('current_scene', '');
}

/** Names a kiosk, and shows it what the current scene gives that name, if anything. */
export async function nameKiosk(db: TypedDb, settings: Settings, address: string | null, name: string): Promise<void> {
  await db.run('UPDATE Kiosks SET name = :name WHERE address = :address', { name, address });
  const currentScene = settings.get('current_scene');
  if (currentScene && currentScene !== '0') {
    const page = await db.value<string>('SELECT page FROM SceneKiosk WHERE sceneid = :sceneid AND kiosk_name = :name', {
      sceneid: currentScene,
      name,
    });
    if (page && page !== '0') {
      await db.run('UPDATE Kiosks SET page = :page WHERE address = :address', { page, address });
    }
  }
}

/** A scene the playlist scheduled for "a few seconds from now". */
export async function maybeApplyPlaylistScene(db: TypedDb): Promise<void> {
  const settings = await Settings.load(db);
  const when = settings.get('playlist_scene_at');
  if (when !== undefined && Number(when) < nowSeconds()) {
    await settings.remove('playlist_scene_at');
    const scene = settings.get('playlist_scene');
    if (scene !== undefined && scene !== '') await applyScene(db, scene);
  }
}

function splitKioskParams(rawPage: string): { page: string; parameters: string } {
  const at = rawPage.indexOf('#');
  if (at >= 0) {
    return { page: rawPage.slice(0, at), parameters: rawPage.slice(at + 1) };
  }
  return { page: rawPage, parameters: '{}' };
}

/**
 * The kiosk's assigned page, registering the kiosk on its first poll.
 * A page starting with "!" asks the kiosk to reload once.
 */
export async function kioskPage(db: TypedDb, addr: string): Promise<KioskPageResult> {
  const now = nowSeconds();
  const found = await db.one<{ page: string | null; name: string | null }>(
    'SELECT page, name FROM Kiosks WHERE address = :address',
    { address: addr },
  );
  if (found) {
    let rawPage = found.page ?? '';
    let reload = false;
    if (rawPage.startsWith('!')) {
      rawPage = rawPage.slice(1);
      reload = true;
      await db.run('UPDATE Kiosks SET last_contact = :now, page = :page WHERE address = :address', {
        now, address: addr, page: rawPage,
      });
    } else {
      await db.run('UPDATE Kiosks SET last_contact = :now WHERE address = :address', { now, address: addr });
    }
    if (rawPage !== '' && rawPage !== '0') {
      const { page, parameters } = splitKioskParams(rawPage);
      return { page, name: found.name ?? '', reload, parameters };
    }
  } else {
    await db.run('INSERT INTO Kiosks(address, page, last_contact) VALUES(:address, :page, :now)', {
      address: addr, page: IDENTIFY_PAGE, now,
    });
  }
  const fallbackPage = (await Settings.load(db)).string('kiosk-page', IDENTIFY_PAGE);
  return { page: fallbackPage, parameters: '{}', reload: false };
}

/** The scene to show while racing, if one is set. */
export async function maybeApplyRacingScene(db: TypedDb): Promise<void> {
  const scene = (await Settings.load(db)).string('racing_scene', '');
  if (scene !== '' && scene !== '0') await applyScene(db, scene);
}

/** A leading "!" on the page makes the kiosk reload once. */
export async function markKioskForReload(db: TypedDb, addr: string): Promise<void> {
  await db.run("UPDATE Kiosks SET page = '!' || page WHERE address = :address AND SUBSTR(page, 1, 1) <> '!'", {
    address: addr,
  });
}

const MADLIB_ADJECTIVES = ['abundant', 'delightful', 'high', 'nutritious', 'square',
  'adorable', 'dirty', 'hollow', 'obedient', 'steep', 'agreeable',
  'drab', 'hot', 'obnoxious', 'sticky', 'alive', 'dry', 'hot',
  'odd', 'straight', 'angry', 'dusty', 'huge', 'old-fashioned',
  'strong', 'beautiful', 'eager', 'icy', 'orange', 'substantial',
  'better', 'early', 'immense', 'panicky', 'sweet', 'bewildered',
  'easy', 'important', 'petite', 'swift', 'big', 'elegant',
  'inexpensive', 'plain', 'tall', 'bitter', 'embarrassed', 'itchy',
  'powerful', 'tart', 'black', 'empty', 'jealous', 'prickly',
  'tasteless', 'blue', 'faint', 'jolly', 'proud', 'teeny',
  'boiling', 'faithful', 'juicy', 'puny', 'teeny-tiny', 'brave',
  'famous', 'kind', 'purple', 'tender', 'breeze', 'fancy', 'large',
  'purring', 'thankful', 'broad', 'fast', 'late', 'quaint',
  'thoughtless', 'broken', 'fat', 'lazy', 'quick', 'tiny', 'bumpy',
  'few', 'light', 'quiet', 'ugliest', 'calm', 'fierce', 'little',
  'rainy', 'ugly', 'careful', 'filthy', 'lively', 'rapid', 'uneven',
  'chilly', 'flaky', 'long', 'red', 'uninterested', 'chubby',
  'flat', 'loose', 'relieved', 'unsightly', 'clean', 'fluffy',
  'loud', 'repulsive', 'uptight', 'clever', 'freezing', 'low',
  'rich', 'vast', 'clumsy', 'fresh', 'lumpy', 'rotten',
  'victorious', 'cold', 'full', 'magnificent', 'round', 'warm',
  'colossal', 'gentle', 'mammoth', 'salty', 'weak', 'cool',
  'gifted', 'many', 'scary', 'wet', 'creepy', 'gigantic', 'massive',
  'scrawny', 'west', 'crooked', 'glamorous', 'melted', 'screeching',
  'whispering', 'cuddly', 'gray', 'messy', 'shallow', 'white',
  'curly', 'greasy', 'miniature', 'short', 'wide', 'curved',
  'great', 'modern', 'shy', 'wide-eyed', 'damaged', 'green',
  'mushy', 'silly', 'witty', 'damp', 'grumpy', 'mysterious',
  'skinny', 'wooden', 'dead', 'handsome', 'narrow', 'slow',
  'worried', 'deafening', 'happy', 'nervous', 'small', 'wrong',
  'deep', 'heavy', 'nice', 'soft', 'yellow', 'defeated', 'helpful',
  'noisy', 'sparkling', 'young', 'delicious', 'helpless',
  'numerous', 'sparse', 'yummy'];

const MADLIB_NOUNS = ['apple', 'fifth', 'scale', 'arithmetic', 'finger', 'seashore',
  'badge', 'flock', 'sidewalk', 'basket', 'frame', 'sleet',
  'basketball', 'furniture', 'smoke', 'battle', 'geese', 'bathtub',
  'beast', 'ghost', 'nose', 'beetle', 'giraffe', 'sidewalk',
  'beggar', 'governor', 'boy', 'brain', 'honey', 'stage', 'bubble',
  'hope', 'station', 'bucket', 'income', 'throat', 'cactus',
  'island', 'throne', 'cannon', 'jeans', 'title', 'cow', 'judge',
  'toothbrush', 'celery', 'lamp', 'turkey', 'cellar', 'lettuce',
  'umbrella', 'cloth', 'marble', 'underwear', 'coach', 'month',
  'vacation', 'coast', 'north', 'south', 'east', 'west',
  'vegetable', 'crate', 'ocean', 'poison', 'cream', 'patch',
  'riddle', 'girl', 'plane', 'scale', 'donkey', 'playground',
  'visitor', 'earthquake', 'poison', 'voyage', 'feast', 'riddle',
  'year'];

/** A memorable two-word nickname derived from the kiosk's address. */
export function madlibString(addr: string): string {
  const crc = crc32(Buffer.from(addr, 'utf8'));
  return `${MADLIB_ADJECTIVES[crc % MADLIB_ADJECTIVES.length]} ${MADLIB_NOUNS[Math.floor(crc / 65536) % MADLIB_NOUNS.length]}`;
}

/** Kiosks heard from in the last minute, after dropping those silent for an hour. */
export async function allKiosks(db: TypedDb): Promise<KioskSummary[]> {
  const now = nowSeconds();
  await db.run('DELETE FROM Kiosks WHERE :now - last_contact > 3600', { now });
  return (await db.all<{ address: string; name: string | null; page: string | null; last_contact: number }>(
    'SELECT address, name, page, last_contact FROM Kiosks WHERE :now - last_contact < 60'
    + " ORDER BY CASE name WHEN 'Main' THEN '' ELSE name END, address, last_contact",
    { now },
  )).map((row) => {
    let rawPage = row.page ?? '';
    let reload = false;
    if (rawPage.startsWith('!')) {
      rawPage = rawPage.slice(1);
      reload = true;
    }
    const { page } = splitKioskParams(rawPage);
    return {
      name: row.name && row.name !== '0' ? row.name : '',
      address: row.address,
      madlib: madlibString(row.address),
      last_contact: Number(row.last_contact),
      page,
      reload,
      age: now - Number(row.last_contact),
      parameters: null,
    };
  });
}

function kioskPagesWithPrefix(prefix: string, cwd: string, listed?: string[]): { brief: string; full: string }[] {
  const dir = isAbsolute(prefix) ? prefix : resolve(cwd, prefix);
  let names: string[] = listed ?? [];
  if (!listed) {
    try {
      if (statSync(dir).isDirectory()) names = readdirSync(dir);
    } catch { /* not a directory */ }
  }
  const entries = names.filter((e) => e.endsWith('.kiosk'))
    .map((e) => ({ brief: e.slice(0, -6), full: prefix + sep + e }));
  return entries.sort((a, b) => (a.brief < b.brief ? -1 : a.brief > b.brief ? 1 : a.full < b.full ? -1 : a.full > b.full ? 1 : 0));
}

/** The kiosk displays DerbyNext has (apps/web/src/kiosk), by page name. */
export const BUILT_IN_KIOSK_PAGES = ['award-presentations', 'derbynext', 'flag', 'gallery', 'identify', 'now-racing', 'ondeck',
  'please-check-in', 'qrcode', 'results-by-racer', 'standings', 'welcome'];

/** The .kiosk pages in the website's and the config folder's kiosks folders. */
export function allKioskPages(websiteDir: string, configdirRaw: string): { brief: string; full: string }[] {
  const prefix = websiteDir + sep;
  const fromDisk = websiteFiles().list('kiosks') ?? [];
  const builtIn = fromDisk.length > 0 ? fromDisk : BUILT_IN_KIOSK_PAGES.map((p) => `${p}.kiosk`);
  return [...kioskPagesWithPrefix(websiteDir + sep + 'kiosks', websiteDir, builtIn),
    ...kioskPagesWithPrefix(configdirRaw + sep + 'kiosks', websiteDir)]
    .map((e) => (e.full.startsWith(prefix) ? { brief: e.brief, full: e.full.slice(prefix.length) } : e));
}

/** Each scene with the pages it assigns, by kiosk name ("Main" first). */
export async function allScenes(db: TypedDb): Promise<SceneRecord[]> {
  const scenes: SceneRecord[] = [];
  for (const row of await db.all<{ sceneid: number; name: string; kiosk_name: string | null; page: string | null }>(
    'SELECT sceneid, name, kiosk_name, page FROM Scenes LEFT JOIN SceneKiosk USING (sceneid)'
    + " ORDER BY Scenes.sortorder, CASE kiosk_name WHEN 'Main' THEN '' ELSE kiosk_name END",
  )) {
    const last = scenes[scenes.length - 1];
    if (!last || last.sceneid !== row.sceneid) {
      scenes.push({ sceneid: row.sceneid, name: row.name, kiosks: [] });
    }
    if (row.kiosk_name) {
      const { page, parameters } = splitKioskParams(row.page ?? '');
      scenes[scenes.length - 1].kiosks.push({ kiosk_name: row.kiosk_name, page, parameters });
    }
  }
  return scenes;
}

/** Grouping for query.scene.list: only scenes that assign at least one kiosk. */
export async function sceneList(db: TypedDb): Promise<SceneListRecord[]> {
  const scenes: SceneListRecord[] = [];
  let lastSceneid = -1;
  for (const row of await db.all<{ sceneid: number; name: string; kiosk_name: string; page: string | null }>(
    'SELECT sceneid, name, kiosk_name, page FROM Scenes INNER JOIN SceneKiosk USING (sceneid)'
    + ' ORDER BY Scenes.sortorder, kiosk_name',
  )) {
    if (row.sceneid !== lastSceneid) {
      scenes.push({ name: row.name, kiosks: [] });
      lastSceneid = row.sceneid;
    }
    const { page, parameters } = splitKioskParams(row.page ?? '');
    scenes[scenes.length - 1].kiosks.push({ kiosk_name: row.kiosk_name, page, parameters });
  }
  return scenes;
}

// ---- Pairing a screen by code ----

const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O, which look like 1 and 0

/** The four letters a new screen shows, so it can be added by typing them (DerbyNext). */
export function pairingCode(addr: string): string {
  let n = crc32(Buffer.from(`pair:${addr}`, 'utf8'));
  let code = '';
  for (let i = 0; i < 4; ++i) {
    code += CODE_LETTERS[n % CODE_LETTERS.length];
    n = Math.floor(n / CODE_LETTERS.length);
  }
  return code;
}

export type PairResult = { ok: true; address: string; name: string } | { ok: false; message: string };

/**
 * Names the screen showing `code` (heard from in the last ten minutes): "Main"
 * for the first screen, then "Screen 2", "Screen 3"…, unless a name is given.
 * A screen with nothing to show yet shows what Main shows, or Welcome.
 */
export async function pairKiosk(db: TypedDb, settings: Settings, code: string, wanted = ''): Promise<PairResult> {
  const now = nowSeconds();
  const want = code.trim().toUpperCase().replaceAll('0', 'O').replace(/[^A-Z]/g, '');
  const kiosks = await db.all<{ address: string; name: string | null; page: string | null }>(
    'SELECT address, name, page FROM Kiosks WHERE :now - last_contact < 600', { now });
  const found = kiosks.find((k) => pairingCode(k.address) === want);
  if (!found) return { ok: false, message: `No screen is showing ${want || 'that code'}. Check the screen is on and the letters match.` };
  const taken = new Set(kiosks.filter((k) => k.address !== found.address).map((k) => k.name ?? ''));
  let name = wanted.trim();
  if (!name) {
    name = taken.has('Main') ? '' : 'Main';
    for (let n = 2; !name; ++n) if (!taken.has(`Screen ${n}`)) name = `Screen ${n}`;
  }
  await nameKiosk(db, settings, found.address, name);
  const page = await db.value<string>('SELECT page FROM Kiosks WHERE address = :address', { address: found.address }) ?? '';
  if (page === '' || page.replace(/\\/g, '/').endsWith('identify.kiosk')) {
    const mainPage = await db.value<string>(
      "SELECT page FROM Kiosks WHERE name = 'Main' AND address <> :address AND page NOT LIKE '%identify.kiosk%' ORDER BY last_contact DESC",
      { address: found.address });
    await db.run('UPDATE Kiosks SET page = :page WHERE address = :address',
      { page: mainPage ?? `kiosks${sep}welcome.kiosk`, address: found.address });
  }
  return { ok: true, address: found.address, name };
}
