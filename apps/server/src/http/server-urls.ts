// The addresses phones and other devices on the venue network can use to
// reach this server, for QR codes (mobile check-in, kiosk links).

import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join, posix } from 'node:path';
import { hosted } from '../db/race-db.ts';

/**
 * A config-url file in the config folder names the address outright.
 * Otherwise: behind a proxy, the address the browser used; directly, each
 * of this machine's network addresses on the port the browser used.
 */
export function preferredUrls(req: IncomingMessage, configDir: string, useHttps: boolean): string[] {
  try {
    return [readFileSync(join(configDir, 'config-url'), 'utf8').trim()];
  } catch {
    // no config-url file
  }
  const scheme = useHttps ? 'https' : 'http';
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  let folder = posix.dirname(path);
  if (folder === '/') folder = '';
  const host = req.headers.host;
  if (host && req.headers['x-forwarded-for'] && (hosted() || process.env.DERBYNEXT_TRUST_PROXY === '1')) {
    return [`${scheme}://${host}${folder}`];
  }
  const port = host?.match(/:(\d+)$/)?.[1];
  const addresses = Object.values(networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a!.address);
  if (addresses.length === 0) return host ? [`${scheme}://${host}${folder}`] : [''];
  return addresses.map((a) => `${scheme}://${a}${port ? `:${port}` : ''}${folder}`);
}
