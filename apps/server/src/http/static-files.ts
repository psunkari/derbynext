// Static browser files (scripts, stylesheets, images, sounds): read from the
// website folder in development, or from the assets embedded in a
// single-file build.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sea from 'node:sea';
import { extname, join, normalize, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

const TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

/** Folders that hold server code or private data, never served. */
const PRIVATE_DIRS = new Set(['local', 'print', 'fonts']);

export interface StaticFile {
  body: Buffer;
  /** Changes whenever the contents do. */
  etag: string;
}

export interface StaticFiles {
  get(path: string): StaticFile | undefined;
  /** The names in a folder (subfolders end with "/"), or undefined if there's no such folder. */
  list(dir: string): string[] | undefined;
}

let website: StaticFiles | undefined;

/** The website folder's files (pages, scripts, images and kiosk pages): from disk, or a single-file build. */
export function websiteFiles(): StaticFiles {
  website ??= diskFiles(fileURLToPath(new URL('../../../../website', import.meta.url)));
  return website;
}

export function setWebsiteFiles(files: StaticFiles): void {
  website = files;
}

/** Normalizes a URL path to a relative file path, or undefined if it isn't one we serve. */
export function staticPath(urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  const rel = normalize(decoded).replace(/^[/\\]+/, '');
  if (rel === '' || rel.startsWith('..') || rel.includes('\0')) return undefined;
  const first = rel.split(/[/\\]/)[0];
  if (PRIVATE_DIRS.has(first) || !(extname(rel).toLowerCase() in TYPES)) return undefined;
  return rel;
}

/** Files from a folder on disk, revalidated against their modification time. */
export function diskFiles(root: string): StaticFiles {
  return {
    get(rel) {
      const file = join(root, rel);
      if (!file.startsWith(root + sep)) return undefined;
      try {
        const st = statSync(file);
        if (!st.isFile()) return undefined;
        return { body: readFileSync(file), etag: `"${st.size.toString(36)}-${st.mtimeMs.toString(36)}"` };
      } catch {
        return undefined;
      }
    },
    list(dir) {
      const at = join(root, dir);
      if (at !== root && !at.startsWith(root + sep)) return undefined;
      try {
        return readdirSync(at, { withFileTypes: true }).map((e) => (e.isDirectory() ? e.name + '/' : e.name));
      } catch {
        return undefined;
      }
    },
  };
}

/** Where a single-file build lists every website file it was made from. */
export const MANIFEST_ASSET = 'website/.derbynext-manifest.json';

/**
 * Files embedded in a single-file build (keys are paths relative to the
 * website folder, with "/" separators), or undefined when not running as one.
 */
export function embeddedFiles(buildId: string): StaticFiles | undefined {
  if (!sea.isSea()) return undefined;
  const cache = new Map<string, StaticFile | null>();
  let manifest: string[] | undefined;
  return {
    list(dir) {
      manifest ??= JSON.parse(Buffer.from(sea.getRawAsset(MANIFEST_ASSET)).toString('utf8')) as string[];
      const prefix = dir.split(sep).join('/').replace(/\/+$/, '');
      const start = prefix === '' ? '' : prefix + '/';
      const names = new Set<string>();
      for (const path of manifest) {
        if (!path.startsWith(start)) continue;
        const rest = path.slice(start.length);
        const slash = rest.indexOf('/');
        names.add(slash < 0 ? rest : rest.slice(0, slash + 1));
      }
      return names.size ? [...names] : undefined;
    },
    get(rel) {
      const key = `website/${rel.split(sep).join('/')}`;
      if (!cache.has(key)) {
        try {
          cache.set(key, { body: Buffer.from(sea.getRawAsset(key)), etag: `"${buildId}"` });
        } catch {
          cache.set(key, null);
        }
      }
      return cache.get(key) ?? undefined;
    },
  };
}

/**
 * Server-side folders a browser never needs (they could hold race settings,
 * such as local/).
 */
export function isPrivatePath(urlPath: string): boolean {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return false; }
  const first = normalize(decoded).replace(/^[/\\]+/, '').split(/[/\\]/)[0];
  return ['local', 'fonts'].includes(first);
}

/** Answers GET/HEAD for a static file; returns false if this isn't one. */
export function serveStatic(files: StaticFiles, req: IncomingMessage, res: ServerResponse, urlPath: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const rel = staticPath(urlPath);
  const file = rel === undefined ? undefined : files.get(rel);
  if (!rel || !file) return false;
  const headers = {
    'content-type': TYPES[extname(rel).toLowerCase()],
    'cache-control': 'no-cache',
    etag: file.etag,
    'x-derbynext-route': 'node',
  };
  if (req.headers['if-none-match'] === file.etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  res.writeHead(200, { ...headers, 'content-length': file.body.length });
  res.end(req.method === 'HEAD' ? undefined : file.body);
  return true;
}
