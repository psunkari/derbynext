// The replay harness: a DerbyNext server in a temporary folder, and a
// recorded session (fixtures/replay/requests.jsonl.gz) sent to it. Used by
// replay.test.ts, and by record-replay.ts to record the session again.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHostedRace, forgetSlug, hosted, hostedRaceKey, postgresUrl, raceDb, serverPool } from '../src/db/race-db.ts';
import { ensureRace } from '../src/setup/first-run.ts';
import { readInstallation } from '../src/setup/installation.ts';
import { ChangeFeed } from '../src/live/change-feed.ts';
import { sessionStoreFor } from '../src/session/store.ts';
import { createServer } from '../src/server.ts';
import { buildRegistry } from '../src/routes/index.ts';
import { AppContext } from '../src/app-context.ts';
import { SESSION_COOKIE } from '../src/session/node-sessions.ts';
import { diskFiles, setWebsiteFiles } from '../src/http/static-files.ts';
import { buildPages } from '../src/pages/index.ts';
import { createHash } from 'node:crypto';

// Tests sign in with the local role passwords, hosted too (test/accounts.test.ts checks they're off otherwise)
process.env.DERBYNEXT_HOSTED_ROLE_PASSWORDS ??= '1';


export interface Exchange {
  method: string;
  url: string;
  cookie?: string;
  contentType?: string;
  body?: { text: string } | { base64: string };
  status: number;
  setSession?: string;
  givesToken?: boolean;
  reply?: { text: string } | { sha256: string };
}

export const fixturesDir = fileURLToPath(new URL('./fixtures/replay/', import.meta.url));
const websiteDir = fileURLToPath(new URL('../../../website', import.meta.url));

/** The hosted race the session replays into, if hosted. */
let hostedSlug = '';

/** What raceDb() opens for the replayed race: its file, or (hosted) the race. */
export function replayRaceKey(): string {
  return hostedSlug ? hostedRaceKey(hostedSlug) : replayDbPath;
}

/** What differs from run to run: folders, addresses, times, random ids. */
export function normalize(text: string, dbPath: string, mediaRoot: string, host: string): string {
  const esc = (s: string) => s.replaceAll('/', '\\/');
  // Hosted, the race is named by its address where a local race names its file
  if (hostedSlug) {
    text = text.split(`<p>race:${hostedSlug}</p>`).join(`<p>SQLITE: ${dbPath}</p>`)
      .split(`"sqlite_path": "race:${hostedSlug}"`).join(`"sqlite_path": "${dbPath}"`)
      .split(`race:${hostedSlug}`).join(`sqlite:${dbPath}`);
  }
  return text
    .split(dbPath).join('<db-path>').split(esc(dbPath)).join('<db-path>')
    .split(mediaRoot).join('<media-root>').split(esc(mediaRoot)).join('<media-root>')
    .split(host).join('<host>')
    .replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/g, '<datetime>')
    .replace(/\b1[6-9]\d{8}\b/g, '<epoch>')
    .replace(/\b1[6-9]\d{11}\b/g, '<epoch-ms>')
    .replace(/derbynext-media\.\d+/g, 'derbynext-media.<port>')
    .replace(/timer-\d{8}-\d{4}-\d{2}\.log/g, 'timer-<date>.log')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>')
    .replace(/\b(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2},? \d{4}\b/g, '<long-date>')
    .replace(/localhost:\d+/g, 'localhost:<port>')
    .replace(/(var g_version = \{branch: )"[^"]*",(\s*revision: )\d+/g, '$1"<branch>",$2<n>')
    .replace(/127\.0\.0\.1:\d+/g, '<host>')
    .replace(/"itemvalue": "(?:curl\\?\/[^"]+|node)"/g, '"itemvalue": "<user-agent>"')
    .replace(/\(-?\d+ sec\.\)/g, '(<n> sec.)')
    .replace(/"duration": [0-9.eE+-]+/g, '"duration": <t>')
    .replace(/"madlib": "[^"]*"/g, '"madlib": "<madlib>"')
    .replace(/"age": \d+/g, '"age": <n>')
    .replace(/"ymd": "[0-9: -]+"/g, '"ymd": "<ymd>"')
    .replace(/"(load|inject|update|master-heat|constructed|scoring|run-\d+-[a-z0-9-]+)": \d+/g, '"$1": <s>')
    .replace(/"identifier": "[A-Za-z0-9_-]{24,40}"/g, '"identifier": "<session-id>"')
    .replace(/("itemkey": "token-salt",\s*\n\s*"itemvalue": ")[^"]*"/g, '$1<salt>"')
    .replace(/kiosk(\d+)-[A-Za-z0-9]{6}/g, 'kiosk$1-<id>')
    .replace(/(id="mobile-checkin-token" type="hidden" value=")\d+\.[0-9a-f]+/g, '$1<token>')
    .replace(/^var g_preferred_urls = \[[\s\S]*?\];$/m, "var g_preferred_urls = <this server's addresses>;")
    .replace(/^var g_url = ".*";$/m, "var g_url = <this server's address>;")
    .replace(/"drivers": ?\[[^\]]*\]/g, '"drivers": []');
}

/** The database's rows, table by table, sorted, with what differs from run to run normalized. */
export async function dumpDb(path: string, dbPath: string, mediaRoot: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const dump = (name: string, rows: Record<string, unknown>[]) => {
    out[name] = rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k,
      (name.toLowerCase() === 'voters' && k === 'identifier')
        || (name.toLowerCase() === 'raceinfo' && k === 'itemvalue' && (r.itemkey === 'token-salt' || r.itemkey === 'user-agent')) ? '<random>'
        : typeof v === 'string' ? normalize(v, dbPath, mediaRoot, '\u0000')
          : typeof v === 'number' && Number.isInteger(v) && v >= 1.6e9 && v < 2e9 ? '<epoch>'
            : typeof v === 'number' && Number.isInteger(v) && v >= 1.6e12 && v < 2e12 ? '<epoch-ms>' : v,
    ])))).sort();
  };
  if (postgresUrl()) {
    // The race as the server keeps it there; Postgres names tables in lower case
    const db = await raceDb(path === replayDbPath ? replayRaceKey() : path);
    for (const { name } of await db.all<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name",
    )) dump(name, await db.all(`SELECT * FROM ${name}`));
    return out;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
    for (const { name } of tables) dump(name, db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]);
  } finally {
    db.close();
  }
  return out;
}

export function extractSessId(header: string | string[] | null, name: string): string | null {
  for (const item of Array.isArray(header) ? header : [header ?? '']) {
    const m = new RegExp(`${name}=([^;\\s]+)`).exec(item);
    if (m) return m[1]!;
  }
  return null;
}

export function isBinary(ct: string): boolean {
  const lower = ct.toLowerCase();
  return lower.startsWith('image/') || lower.startsWith('application/pdf') || lower.startsWith('application/octet-stream');
}

/** Runs the recorded exchanges; onReply sees each one's reply (normalized). */
export async function replay(exchanges: Exchange[], onReply: (i: number, e: Exchange, status: number,
  reply: { text: string } | { sha256: string } | undefined, sessionId: string | null, token: string | null) => boolean | void): Promise<void> {
  const sessions = new Map<string, string>();
  let token = '';
  const place = (s: string) => s.split('<db-path>').join(replayDbPath).split('<media-root>').join(replayMediaRoot).split('<host>').join(replayHost);
  for (let i = 0; i < exchanges.length; i++) {
    const e = exchanges[i]!;
    const headers: Record<string, string> = {};
    if (e.contentType) headers['content-type'] = e.contentType;
    if (e.cookie) headers['cookie'] = e.cookie.replace(/<(S\d+)>/g, (_, s: string) => sessions.get(s) ?? s);
    const body = !e.body ? undefined : 'text' in e.body ? Buffer.from(place(e.body.text), 'utf8') : Buffer.from(e.body.base64, 'base64');
    let res = await fetch(`${baseUrl}${place(e.url).replace('<tok>', token)}`,
      { method: e.method, headers, body: body ? new Uint8Array(body) : undefined, redirect: 'manual' });
    // Hosted, a race's photos come by a signed link to the media store: what the browser ends up with is the photo
    const setCookies = res.headers.getSetCookie();
    const location = res.headers.get('location') ?? '';
    if (hostedSlug && res.status === 302 && location.includes('/_derbynext/media/')) res = await fetch(location);
    const id = extractSessId(setCookies, SESSION_COOKIE);
    if (id && e.setSession) sessions.set(e.setSession, id);
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get('content-type') ?? '';
    const text = isBinary(ct) ? '' : buf.toString('utf8');
    const tok = /tok=(\d+\.[0-9a-f]+)/.exec(text) ?? /id="mobile-checkin-token" type="hidden" value="(\d+\.[0-9a-f]+)"/.exec(text);
    if (tok) token = tok[1]!;
    const reply = isBinary(ct) ? { sha256: createHash('sha256').update(buf).digest('hex') }
      : { text: normalize(text, replayDbPath, replayMediaRoot, replayHost) };
    if (onReply(i, e, res.status, reply, id, tok ? token : null) === false) break;
  }
}

let tmpRoot: string;
let server: http.Server;
let changes: ChangeFeed;
let baseUrl: string;
let replayHost: string;
export let replayDbPath: string;
export let replayMediaRoot: string;

export async function startServer(): Promise<void> {
  tmpRoot = mkdtempSync(join(tmpdir(), 'derbynext-golden-replay-'));
  const dataDir = join(tmpRoot, 'data');
  const configDir = join(dataDir, 'config');
  replayDbPath = join(tmpRoot, 'replay.sqlite');
  // Hosted, a race's photos and videos can only be in its own folder (under the data folder)
  if (hosted()) hostedSlug = `replay-${randomBytes(6).toString('hex')}`;
  replayMediaRoot = hosted() ? join(dataDir, 'hosted', hostedSlug, 'media') : join(tmpRoot, 'media');
  for (const sub of ['head', 'car', 'video', 'log']) {
    mkdirSync(join(replayMediaRoot, sub), { recursive: true });
  }

  ensureRace({ configDir, dataDir });
  const store = sessionStoreFor(join(configDir, 'sessions.sqlite'));
  const staticFiles = diskFiles(websiteDir);
  setWebsiteFiles(staticFiles);

  // The fixtures were recorded in UTC (results' times, the timecheck).
  process.env.TZ = 'UTC';
  const timezone = 'UTC';
  const readEnvironment = () => readInstallation({ cwd: websiteDir, configDir, dataDir, timezone });
  const app = new AppContext(store, readEnvironment);
  const registry = buildRegistry({ app, log: () => {} });
  const pages = { pages: buildPages(), env: app.pageEnvironment() };

  changes = new ChangeFeed();
  ({ server } = createServer({
    app,
    changes,
    staticFiles,
    pages,
    registry,
    dbPath: replayDbPath,
  }));

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  replayHost = `127.0.0.1:${port}`;
  // Hosted: an empty race at its own address, which the session's set-up then sets up
  let path = '';
  if (hosted()) {
    path = `/${hostedSlug}`;
    await createHostedRace(hostedSlug, { empty: true, alias: replayDbPath });
    // The session has more racers than a hosted race may by default
    await (await serverPool()).query('UPDATE derby_data.races SET max_racers = 5000 WHERE slug = $1', [hostedSlug]);
    forgetSlug(hostedSlug);
  }
  baseUrl = `http://${replayHost}${path}`;
}

export function stopServer(): void {
  changes?.close();
  server?.close();
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
}
