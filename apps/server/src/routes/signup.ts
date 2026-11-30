// Family sign-up (domain/families.ts): the parent's page /signup and its
// calls, and the organizer's switch for it (action signup.open).
//
// A family's key lives in a cookie, set the first time the sign-up link is
// opened (or by ?family= on the family's own link, to carry it to another
// phone). Every call answers with that family's racers only.

import { Refusal } from '../calls/define.ts';
import { basePath, racePath } from '../http/race-context.ts';
import { websiteFiles } from '../http/static-files.ts';
import { printContext } from '../printables/context.ts';
import type { Award } from '../printables/documents/award.ts';
import { loadPdfkit, PdfkitSurface } from '../printables/pdfkit-surface.ts';
import { renderDocument } from '../printables/render.ts';
import { sep } from 'node:path';
import type { AppContext } from '../app-context.ts';
import { currentSchema } from '../db/schema.ts';
import type { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import {
  addFamilyRacer, editFamilyRacer, familyCodesOn, familyForRacer, familyFromCode, familyOwns, familyRacers, followRacer, racerSummary, resultsShared, isFamilyKey, newFamilyKey, removeFamilyRacer,
  SignupError, signupOpen,
} from '../domain/families.ts';
import { assignPhoto, folderTrouble, isSvgUpload, photoFolder, storedName } from '../domain/photo-library.ts';
import { NO_PUBLIC_PHONES, PUBLIC_PHONES, publicPhones } from '../domain/phones.ts';
import { Photos } from '../domain/photos.ts';
import { readPlan } from '../domain/plan.ts';
import { recordAction } from '../domain/racers.ts';
import { loadSession, openSessionDatabase } from '../http/middleware.ts';
import { parseMultipart } from '../http/multipart.ts';
import { clientIp, rateLimiter, sendRateLimited } from '../http/rate-limit.ts';
import { BodyTooLargeError, sendJson } from '../http/router.ts';
import type { HttpContext, Router } from '../http/router.ts';
import type { ChangeFeed } from '../live/change-feed.ts';
import { purposeToken, validPurposeToken } from '../session/mobile-checkin-token.ts';
import { cookieValue, isHttpsRequest } from '../session/node-sessions.ts';
import { Permission } from '../session/permissions.ts';
import { action, field, refuse } from '../calls/define.ts';
import { stripImageMetadata } from '../media/strip-exif.ts';

const FAMILY_COOKIE = 'dn_family';
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif']);
const MAX_RACERS_PER_FAMILY = 10;
/** The sign-up link works for this long after the organizer opens sign-up or shows the link */
const LINK_MINUTES = 60 * 24 * 60;

/** The sign-up link's token, made afresh each time it's shown (any unexpired one still works). */
export async function signupToken(settings: Settings): Promise<string> {
  return await purposeToken(settings, 'signup', LINK_MINUTES);
}

/** Whether the request carries a valid dn_family cookie that owns at least one racer in this race. */
export async function hasValidFamilyCookie(req: HttpContext['req'], db: TypedDb): Promise<boolean> {
  const family = cookieValue(req.headers.cookie, FAMILY_COOKIE);
  if (!isFamilyKey(family)) return false;
  try {
    return (await familyRacers(db, family)).length > 0;
  } catch {
    return false;
  }
}

/** Wrong family codes allowed from one address in CODE_WINDOW, so codes can't be guessed. */
const CODE_TRIES = 10;
const CODE_WINDOW = 10 * 60 * 1000;
const MAX_CODE_MISS_ENTRIES = 5_000;
const codeMisses = new Map<string, number[]>();

function tooManyMisses(address: string, now = Date.now()): boolean {
  const recent = (codeMisses.get(address) ?? []).filter((t) => now - t < CODE_WINDOW);
  if (recent.length === 0) {
    codeMisses.delete(address);
    return false;
  }
  codeMisses.set(address, recent);
  return recent.length >= CODE_TRIES;
}

function miss(address: string, now = Date.now()): void {
  if (codeMisses.size >= MAX_CODE_MISS_ENTRIES && !codeMisses.has(address)) {
    for (const [ip, times] of codeMisses) {
      if (times.every((t) => now - t >= CODE_WINDOW)) codeMisses.delete(ip);
    }
    if (codeMisses.size >= MAX_CODE_MISS_ENTRIES) {
      const oldest = codeMisses.keys().next().value;
      if (oldest !== undefined) codeMisses.delete(oldest);
    }
  }
  const list = (codeMisses.get(address) ?? []).filter((t) => now - t < CODE_WINDOW);
  list.push(now);
  codeMisses.set(address, list);
}

interface Opened {
  session: Awaited<ReturnType<typeof loadSession>>['session'];
  db: TypedDb;
  settings: Settings;
  cwd: string;
  family: string;
  headers: Record<string, string | string[]>;
}

export function registerSignup(router: Router, app: AppContext, changes?: ChangeFeed): void {
  /**
   * The database and this browser's family. A new family needs a valid,
   * open sign-up link; a family that has signed up before can always see
   * its own racers, and change them while sign-up is open.
   */
  const open = async (ctx: HttpContext, tok: string | null, familyParam: string | null, changing: boolean,
    code: string | null = null): Promise<Opened | null> => {
    const { session, setCookies } = await loadSession(app, ctx.req);
    const dbCtx = await openSessionDatabase(session);
    if (!dbCtx) {
      sendJson(ctx.res, 503, { error: 'not-configured', message: 'The race isn’t set up yet.' });
      return null;
    }
    const { db, settings } = dbCtx;
    const headers: Record<string, string | string[]> = { 'cache-control': 'no-store' };
    // Every family page and call: only at a race that uses families' phones
    if (!publicPhones(settings)) {
      sendJson(ctx.res, 404, { error: 'no-phones', message: NO_PUBLIC_PHONES }, headers);
      return null;
    }
    const cookies = [...setCookies];
    const linkOk = tok !== null && await validPurposeToken(settings, 'signup', tok) && signupOpen(settings);
    let family = cookieValue(ctx.req.headers.cookie, FAMILY_COOKIE);
    if (isFamilyKey(familyParam) && familyParam !== family) family = familyParam;
    if (code) {
      // The family code from a check-in card works whether or not sign-up is open,
      // if the race uses family codes
      if (!familyCodesOn(settings)) {
        sendJson(ctx.res, 404, { error: 'codes-off', message: 'This race doesn’t use family codes.' }, headers);
        return null;
      }
      const address = clientIp(ctx.req);
      if (tooManyMisses(address)) {
        sendJson(ctx.res, 429, { error: 'too-many', message: 'Too many wrong codes. Wait a few minutes and try again.' }, headers);
        return null;
      }
      const joined = await familyFromCode(db, code, isFamilyKey(family) ? family : null);
      if (!joined) {
        miss(address);
        sendJson(ctx.res, 404, { error: 'bad-code', message: 'That code doesn’t match any racer. Check it against the card.' }, headers);
        return null;
      }
      family = joined;
    }
    const validKey = isFamilyKey(family) ? family : null;
    const knownFamily = validKey !== null && (await familyRacers(db, validKey)).length > 0;
    if (!knownFamily && !linkOk) {
      sendJson(ctx.res, 403, {
        error: 'closed',
        message: signupOpen(settings) ? 'This sign-up link has expired. Ask the organizers for a new one.' : 'Sign-up is closed.',
      }, headers);
      return null;
    }
    const familyKey = validKey ?? newFamilyKey();
    if (changing && !signupOpen(settings)) {
      sendJson(ctx.res, 403, { error: 'closed', message: 'Sign-up is closed; ask at the check-in table.' }, headers);
      return null;
    }
    cookies.push(`${FAMILY_COOKIE}=${familyKey}; Path=${basePath()}; Max-Age=${365 * 24 * 3600}; HttpOnly; SameSite=Lax${isHttpsRequest(ctx.req) ? '; Secure' : ''}`);
    headers['set-cookie'] = cookies;
    return { session, db, settings, cwd: session.cwd, family: familyKey, headers };
  };

  const reply = async (o: Opened, extra: Record<string, unknown> = {}) => {
    const plan = await readPlan(o.db, o.settings);
    const car = (await Photos.load(o.db, o.cwd)).car().lookupOrAny('200x200')!;
    return {
      open: signupOpen(o.settings),
      event: plan.event,
      groupWord: o.settings.labels().partition.singular,
      groups: (await o.db.all<{ name: string }>('SELECT name FROM Partitions ORDER BY sortorder')).map((p) => p.name),
      family: o.family,
      racers: await Promise.all((await familyRacers(o.db, o.family)).map(async (r) => ({
        ...r,
        carphoto: r.carphoto ? '/' + car.urlForFile(r.carphoto, r.racerid) : null,
        race: await followRacer(o.db, r.racerid),
        summary: resultsShared(o.settings) ? await racerSummary(o.db, r.racerid) : null,
      }))),
      shared: resultsShared(o.settings),
      usePoints: o.settings.boolean('use-points'),
      ...extra,
    };
  };

  const readJson = async (ctx: HttpContext): Promise<Record<string, unknown>> => {
    try {
      const v: unknown = JSON.parse((await ctx.readBody()).toString('utf8') || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
    } catch {
      return {};
    }
  };

  const str = (v: unknown) => (typeof v === 'string' ? v : '');

  router.get('/api/signup', async (ctx) => {
    const code = ctx.url.searchParams.get('code');
    if (code) {
      const lim = rateLimiter.allow('signup-code', clientIp(ctx.req), 15, 15 * 60_000);
      if (!lim.ok) { sendRateLimited(ctx.res, lim.retryAfterSec); return; }
    }
    const o = await open(ctx, ctx.url.searchParams.get('tok'), ctx.url.searchParams.get('family'), false, code);
    if (o) sendJson(ctx.res, 200, await reply(o), o.headers);
  });

  router.post('/api/signup/racer', async (ctx) => {
    const lim = rateLimiter.allow('signup-racer', clientIp(ctx.req), 20, 15 * 60_000);
    if (!lim.ok) { sendRateLimited(ctx.res, lim.retryAfterSec); return; }
    const body = await readJson(ctx);
    const o = await open(ctx, str(body['tok']) || null, null, true);
    if (!o) return;
    const input = { firstname: str(body['firstname']), lastname: str(body['lastname']), group: str(body['group']), carname: str(body['carname']) };
    try {
      const racerid = Number(body['racerid'] ?? 0);
      if (racerid > 0) {
        await editFamilyRacer(o.db, o.family, racerid, input);
      } else {
        await o.db.transaction(async () => {
          if ((await familyRacers(o.db, o.family)).length >= MAX_RACERS_PER_FAMILY) {
            throw new SignupError(`A family can sign up at most ${MAX_RACERS_PER_FAMILY} racers here; ask the organizers if you need more.`);
          }
          await recordAction(o.db, { action: 'signup.racer', firstname: input.firstname, lastname: input.lastname });
          await addFamilyRacer(o.db, o.family, input);
        });
      }
      changes?.publish('racer.signup');
      sendJson(ctx.res, 200, await reply(o), o.headers);
    } catch (err) {
      if (!(err instanceof SignupError) && !(err instanceof Refusal)) throw err;
      sendJson(ctx.res, 400, { error: err instanceof Refusal ? err.code : 'invalid', message: err.message }, o.headers);
    }
  });

  router.post('/api/signup/remove', async (ctx) => {
    const body = await readJson(ctx);
    const o = await open(ctx, str(body['tok']) || null, null, true);
    if (!o) return;
    try {
      await removeFamilyRacer(o.db, o.family, Number(body['racerid'] ?? 0));
      changes?.publish('racer.signup');
      sendJson(ctx.res, 200, await reply(o), o.headers);
    } catch (err) {
      if (!(err instanceof SignupError)) throw err;
      sendJson(ctx.res, 400, { error: 'invalid', message: err.message }, o.headers);
    }
  });

  // The racer's certificate, once results are shared: the award they won, or a racing certificate
  router.get('/api/signup/certificate', async (ctx) => {
    const o = await open(ctx, null, null, false);
    if (!o) return;
    const racerid = Number(ctx.url.searchParams.get('racerid') ?? 0);
    if (!await familyOwns(o.db, o.family, racerid) || !resultsShared(o.settings)) {
      sendJson(ctx.res, 403, { error: 'not-yet', message: 'Certificates are ready once the organizers share the results.' }, o.headers);
      return;
    }
    const pdfkit = await loadPdfkit();
    if (!pdfkit) {
      sendJson(ctx.res, 503, { error: 'no-pdf', message: 'Certificates can’t be made here.' }, o.headers);
      return;
    }
    const r = await o.db.one<{ carnumber: number; firstname: string; lastname: string; carname: string | null; class: string; rank: string }>(
      'SELECT carnumber, firstname, lastname, carname, class, rank FROM RegistrationInfo'
      + ' JOIN Classes USING (classid) JOIN Ranks USING (rankid) WHERE racerid = :racerid', { racerid });
    if (!r) return;
    const won = (await racerSummary(o.db, racerid)).awards;
    const awards: Award[] = (won.length ? won : [(await readPlan(o.db, o.settings)).event]).map((awardname, i) => ({
      awardid: -1 - i, awardname, awardtype: won.length ? 'Speed' : 'Other', classid: null, rankid: null, racerid,
      recipient: { carnumber: Number(r.carnumber), firstname: r.firstname, lastname: r.lastname, carname: r.carname ?? '',
        class: r.class, rank: r.rank },
    }));
    const readAsset = (path: string) => websiteFiles().get(path)?.body;
    const print = await printContext({
      db: o.db, cwd: o.cwd, homedir: o.session.homedir as string | false | null,
      configDirAsGiven: o.session.configdir_raw, timezone: o.session.timezone, readAsset,
    });
    const surface = new PdfkitSurface(pdfkit, 'SimpleAwardDocument');
    const result = await renderDocument(print, surface, 'award', 'SimpleAwardDocument', new URLSearchParams(), { awards });
    if (!('pdf' in result)) {
      sendJson(ctx.res, 500, { error: 'pdf', message: 'The certificate couldn’t be made.' }, o.headers);
      return;
    }
    ctx.res.writeHead(200, { ...o.headers, 'content-type': 'application/pdf',
      'content-disposition': `inline; filename="${r.firstname.replace(/[^A-Za-z0-9 -]/g, '')} certificate.pdf"` });
    ctx.res.end(result.pdf);
  });

  // The car's photo, from the parent's camera or photo library
  router.post('/api/signup/photo', async (ctx) => {
    const lim = rateLimiter.allow('signup-photo', clientIp(ctx.req), 20, 15 * 60_000);
    if (!lim.ok) { sendRateLimited(ctx.res, lim.retryAfterSec); return; }
    let form: Awaited<ReturnType<typeof parseMultipart>>;
    try {
      form = parseMultipart(await ctx.readBody(20 * 1024 * 1024), String(ctx.req.headers['content-type'] ?? ''));
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(ctx.res, 413, { error: 'too-large', message: 'That picture is too big.' });
        return;
      }
      form = null;
    }
    const o = await open(ctx, form?.fields.get('tok') ?? null, null, true);
    if (!o) return;
    const racerid = Number(form?.fields.get('racerid') ?? 0);
    const photo = form?.files.get('photo');
    if (!await familyOwns(o.db, o.family, racerid)) {
      sendJson(ctx.res, 403, { error: 'not-yours', message: 'That racer isn’t one of yours.' }, o.headers);
      return;
    }
    if (!photo || photo.data.length === 0 || !IMAGE_TYPES.has(photo.type) || isSvgUpload(photo.filename, photo.type, photo.data)) {
      sendJson(ctx.res, 415, { error: 'type', message: 'Choose a JPEG or PNG picture.' }, o.headers);
      return;
    }
    const repo = (await Photos.load(o.db, o.cwd)).car();
    const dir = photoFolder(repo, o.cwd);
    const trouble = repo.directory === '' ? 'Photos aren’t set up for this race.' : folderTrouble(repo.files, dir, repo.directory);
    if (trouble) {
      sendJson(ctx.res, 409, { error: 'folder', message: trouble }, o.headers);
      return;
    }
    const name = storedName(`car-${racerid}.${photo.type === 'image/png' ? 'png' : photo.type === 'image/gif' ? 'gif' : 'jpg'}`,
      (n) => repo.files.exists(dir + sep + n));
    await repo.files.write(dir + sep + name, stripImageMetadata(photo.data), photo.type);
    await assignPhoto(o.db, repo, racerid, name);
    await recordAction(o.db, { action: 'photo.upload', repo: 'car', photo: name, racer: racerid });
    changes?.publish('photo.upload');
    sendJson(ctx.res, 200, await reply(o), o.headers);
  });

}

/** A family link for a racer added at the door, so their family can follow them too. */
export const familyLink = action({
  name: 'family.link',
  permission: Permission.CheckInRacers,
  ready: currentSchema,
  input: { racer: field.id() },
  async run({ db, settings }, { racer }) {
    if (!publicPhones(settings)) refuse('no-phones', 'This race doesn’t use families’ phones (Plan the Race).');
    const family = await familyForRacer(db, racer);
    if (!family) refuse('no-racer', 'No such racer.');
    return { path: racePath(`/signup?family=${family}`) };
  },
});

/** The organizer shares results with families (after the awards), or takes them back. */
export const signupShare = action({
  name: 'signup.share',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { share: field.bool(false) },
  async run({ settings, log }, { share }) {
    if (!publicPhones(settings)) refuse('no-phones', 'This race doesn’t use families’ phones (Plan the Race).');
    await settings.set('derbynext-share-results', share ? '1' : '0');
    log(share ? 'Shared results with families' : 'Stopped sharing results with families');
    return { shared: resultsShared(settings) };
  },
});

/** The organizer says whose phones reach DerbyNext at the race (also on Plan the Race). */
export const phonesSet = action({
  name: 'phones.set',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { everyone: field.bool(false) },
  async run({ settings, log }, { everyone }) {
    await settings.set(PUBLIC_PHONES, everyone ? '1' : '0');
    log(everyone ? 'Families’ and the audience’s phones can use DerbyNext' : 'Only our own devices use DerbyNext');
    return { everyone: publicPhones(settings) };
  },
});

/** The organizer opens or closes sign-up. */
export const signupOpenCall = action({
  name: 'signup.open',
  permission: Permission.SetUp,
  ready: currentSchema,
  input: { open: field.bool(false) },
  async run({ settings, log }, { open }) {
    if (!publicPhones(settings)) refuse('no-phones', 'This race doesn’t use families’ phones (Plan the Race).');
    await settings.set('derbynext-signup', open ? '1' : '0');
    log(open ? 'Opened family sign-up' : 'Closed family sign-up');
    return { open: signupOpen(settings) };
  },
});

export const signupCalls = [familyLink, signupShare, signupOpenCall, phonesSet] as const;
