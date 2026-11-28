// Where a hosted race's media (photos, replay videos, a practice derby's saved
// race) are kept: objects by key ("races/<race id>/<path in the race's
// folder>"), never public. Browsers get them by short-lived signed links.
//
// Two backends:
// - FolderStore: a folder on this server (development and tests; and a hosted
//   server with no bucket). Its signed links are served by this server at
//   MEDIA_PATH, checked with an HMAC.
// - GcsStore: a Cloud Storage bucket, through its JSON API, with V4 signed
//   links. Credentials: a service account key file (DERBYNEXT_GCS_KEY_FILE),
//   or, on Cloud Run, the metadata server's token and IAM signBlob.
//
// Configured by DERBYNEXT_MEDIA: "gs://<bucket>" for Cloud Storage, or a
// folder path; unset, a folder under the server's data folder.
// DERBYNEXT_GCS_ENDPOINT points the Cloud Storage backend at a stand-in
// (tests) instead of https://storage.googleapis.com.

import { createHash, createHmac, createSign, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export const MEDIA_PATH = '/_derbynext/media/';
/** How long a signed link works. */
export const SIGNED_URL_SECONDS = 15 * 60;

export interface ObjectStore {
  readonly kind: 'folder' | 'gcs';
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  /** Every key starting with prefix (for deleting a whole race). */
  deletePrefix(prefix: string): Promise<void>;
  /** A link a browser can open for the next SIGNED_URL_SECONDS; origin is this site's (for the folder store's links). */
  signedUrl(key: string, origin: string, contentType: string): Promise<string>;
}

/** Keys are plain: letters, digits, and . _ - / within; no "..", no leading "/". */
export function validKey(key: string): boolean {
  return /^[A-Za-z0-9._+\- /()@,'&]+$/.test(key) && !key.split('/').some((s) => s === '' || s === '.' || s === '..') && key.length <= 1024;
}

export class FolderStore implements ObjectStore {
  readonly kind = 'folder' as const;
  readonly #root: string;
  readonly #secret: Buffer;

  constructor(root: string, secret: Buffer) {
    this.#root = resolve(root);
    this.#secret = secret;
  }

  #file(key: string): string {
    if (!validKey(key)) throw new Error(`Bad media key: ${key}`);
    const file = resolve(this.#root, ...key.split('/'));
    if (!file.startsWith(this.#root + sep)) throw new Error(`Bad media key: ${key}`);
    return file;
  }

  async put(key: string, data: Buffer, _contentType?: string): Promise<void> {
    const file = this.#file(key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return readFileSync(this.#file(key));
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    rmSync(this.#file(key), { force: true });
  }

  async deletePrefix(prefix: string): Promise<void> {
    const dir = this.#file(prefix.replace(/\/+$/, ''));
    rmSync(dir, { recursive: true, force: true });
  }

  #sign(key: string, expires: number, contentType: string): string {
    return createHmac('sha256', this.#secret).update(`${key}\n${expires}\n${contentType}`).digest('base64url');
  }

  async signedUrl(key: string, origin: string, contentType: string): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + SIGNED_URL_SECONDS;
    const q = new URLSearchParams({ expires: String(expires), type: contentType, sig: this.#sign(key, expires, contentType) });
    return `${origin}${MEDIA_PATH}${key.split('/').map(encodeURIComponent).join('/')}?${q}`;
  }

  /** A signed link's file, if the link is good and unexpired (the server serves it); null otherwise. */
  checkLink(key: string, query: URLSearchParams): { file: string; contentType: string } | null {
    const expires = Number(query.get('expires'));
    const contentType = query.get('type') ?? '';
    const sig = query.get('sig') ?? '';
    if (!validKey(key) || !Number.isFinite(expires) || expires < Date.now() / 1000) return null;
    const want = Buffer.from(this.#sign(key, expires, contentType));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    const file = this.#file(key);
    return existsSync(file) && statSync(file).isFile() ? { file, contentType } : null;
  }
}

// ---- Cloud Storage ----

interface ServiceAccountKey { client_email: string; private_key: string; token_uri?: string }

/** RFC 3986 encoding of a key's parts, as V4 signing and the XML-style object URL want. */
function encodePath(key: string): string {
  return key.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
}

const encodeQuery = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** "20261126T203000Z" */
function goog4Date(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/**
 * The V4 signed URL's parts for a GET of bucket/key (what Cloud Storage
 * checks): the canonical request and the string to sign. Exported for the
 * tests' stand-in, which checks signatures the same way.
 */
export function v4Canonical(host: string, bucket: string, key: string, query: Record<string, string>): { canonicalRequest: string; stringToSign: string } {
  const sorted = Object.keys(query).filter((k) => k !== 'X-Goog-Signature').sort()
    .map((k) => `${encodeQuery(k)}=${encodeQuery(query[k]!)}`).join('&');
  const canonicalRequest = ['GET', `/${bucket}/${encodePath(key)}`, sorted, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const date = query['X-Goog-Date']!;
  const scope = query['X-Goog-Credential']!.split('/').slice(1).join('/');
  const stringToSign = ['GOOG4-RSA-SHA256', date, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  return { canonicalRequest, stringToSign };
}

export class GcsStore implements ObjectStore {
  readonly kind = 'gcs' as const;
  readonly #bucket: string;
  /** Where the JSON API and signed links point: Cloud Storage, or a stand-in. */
  readonly #endpoint: string;
  readonly #key: ServiceAccountKey | null;
  #token: { value: string; until: number } | null = null;
  #email: string | null = null;

  constructor(bucket: string, options: { endpoint?: string; key?: ServiceAccountKey | null } = {}) {
    this.#bucket = bucket;
    this.#endpoint = (options.endpoint ?? 'https://storage.googleapis.com').replace(/\/+$/, '');
    this.#key = options.key ?? null;
  }

  get #standIn(): boolean {
    return this.#endpoint !== 'https://storage.googleapis.com';
  }

  /** A token for the JSON API: from the key file (a signed JWT), the metadata server (Cloud Run), or none for a stand-in. */
  async #auth(): Promise<Record<string, string>> {
    // A stand-in (tests) takes no token
    if (this.#standIn) return {};
    if (this.#token && this.#token.until > Date.now() + 60_000) return { authorization: `Bearer ${this.#token.value}` };
    let token: { access_token: string; expires_in: number };
    if (this.#key) {
      const now = Math.floor(Date.now() / 1000);
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
        iss: this.#key.client_email, scope: 'https://www.googleapis.com/auth/devstorage.read_write',
        aud: this.#key.token_uri ?? 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
      const jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(this.#key.private_key, 'base64url')}`;
      const res = await fetch(this.#key.token_uri ?? 'https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) throw new Error(`Cloud Storage token: ${res.status} ${await res.text()}`);
      token = await res.json() as typeof token;
    } else {
      const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        { headers: { 'metadata-flavor': 'Google' }, signal: AbortSignal.timeout(8_000) });
      if (!res.ok) throw new Error(`Cloud Storage token from the metadata server: ${res.status}`);
      token = await res.json() as typeof token;
    }
    this.#token = { value: token.access_token, until: Date.now() + token.expires_in * 1000 };
    return { authorization: `Bearer ${token.access_token}` };
  }

  #object(key: string): string {
    if (!validKey(key)) throw new Error(`Bad media key: ${key}`);
    return `${this.#endpoint}/storage/v1/b/${encodeURIComponent(this.#bucket)}/o/${encodeURIComponent(key)}`;
  }

  async put(key: string, data: Buffer, contentType: string): Promise<void> {
    if (!validKey(key)) throw new Error(`Bad media key: ${key}`);
    const url = `${this.#endpoint}/upload/storage/v1/b/${encodeURIComponent(this.#bucket)}/o?uploadType=media&name=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...await this.#auth(), 'content-type': contentType },
      body: new Uint8Array(data),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Cloud Storage upload of ${key}: ${res.status} ${await res.text()}`);
  }

  async get(key: string): Promise<Buffer | null> {
    const res = await fetch(`${this.#object(key)}?alt=media`, { headers: await this.#auth(), signal: AbortSignal.timeout(30_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Cloud Storage read of ${key}: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const res = await fetch(this.#object(key), { method: 'DELETE', headers: await this.#auth(), signal: AbortSignal.timeout(15_000) });
    if (!res.ok && res.status !== 404) throw new Error(`Cloud Storage delete of ${key}: ${res.status}`);
  }

  async deletePrefix(prefix: string): Promise<void> {
    let pageToken = '';
    do {
      const q = new URLSearchParams({ prefix, fields: 'items(name),nextPageToken', ...(pageToken ? { pageToken } : {}) });
      const res = await fetch(`${this.#endpoint}/storage/v1/b/${encodeURIComponent(this.#bucket)}/o?${q}`, {
        headers: await this.#auth(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Cloud Storage list of ${prefix}: ${res.status}`);
      const page = await res.json() as { items?: { name: string }[]; nextPageToken?: string };
      for (const item of page.items ?? []) await this.delete(item.name);
      pageToken = page.nextPageToken ?? '';
    } while (pageToken);
  }

  /** The service account that signs: the key file's, or (Cloud Run) the instance's. */
  async #accountEmail(): Promise<string> {
    if (this.#key) return this.#key.client_email;
    if (!this.#email) {
      const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email',
        { headers: { 'metadata-flavor': 'Google' }, signal: AbortSignal.timeout(8_000) });
      if (!res.ok) throw new Error(`Service account from the metadata server: ${res.status}`);
      this.#email = (await res.text()).trim();
    }
    return this.#email;
  }

  /** Signs with the key file, or (Cloud Run) the IAM Credentials API's signBlob for the instance's service account. */
  async #signBytes(text: string): Promise<{ email: string; signature: string }> {
    if (this.#key) {
      return { email: this.#key.client_email, signature: createSign('RSA-SHA256').update(text).sign(this.#key.private_key, 'hex') };
    }
    this.#email = await this.#accountEmail();
    const res = await fetch(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(this.#email)}:signBlob`, {
      method: 'POST', headers: { ...await this.#auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ payload: Buffer.from(text).toString('base64') }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`signBlob: ${res.status} ${await res.text()}`);
    const signed = await res.json() as { signedBlob: string };
    return { email: this.#email, signature: Buffer.from(signed.signedBlob, 'base64').toString('hex') };
  }

  async signedUrl(key: string, _origin: string, _contentType: string): Promise<string> {
    if (!validKey(key)) throw new Error(`Bad media key: ${key}`);
    const now = new Date();
    const date = goog4Date(now);
    const host = new URL(this.#endpoint).host;
    const email = await this.#accountEmail();
    const query: Record<string, string> = {
      'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
      'X-Goog-Credential': `${email}/${date.slice(0, 8)}/auto/storage/goog4_request`,
      'X-Goog-Date': date,
      'X-Goog-Expires': String(SIGNED_URL_SECONDS),
      'X-Goog-SignedHeaders': 'host',
    };
    const { stringToSign } = v4Canonical(host, this.#bucket, key, query);
    const { signature } = await this.#signBytes(stringToSign);
    const q = Object.keys(query).sort().map((k) => `${encodeQuery(k)}=${encodeQuery(query[k]!)}`).join('&');
    return `${this.#endpoint}/${this.#bucket}/${encodePath(key)}?${q}&X-Goog-Signature=${signature}`;
  }
}

let configured: ObjectStore | null = null;

/** This server's media store (DERBYNEXT_MEDIA), made once. dataDir: the default folder's parent. */
export function mediaStore(dataDir: string): ObjectStore {
  if (configured) return configured;
  const setting = process.env.DERBYNEXT_MEDIA ?? '';
  if (setting.startsWith('gs://')) {
    const keyFile = process.env.DERBYNEXT_GCS_KEY_FILE;
    configured = new GcsStore(setting.slice('gs://'.length).replace(/\/+$/, ''), {
      ...(process.env.DERBYNEXT_GCS_ENDPOINT ? { endpoint: process.env.DERBYNEXT_GCS_ENDPOINT } : {}),
      key: keyFile ? JSON.parse(readFileSync(keyFile, 'utf8')) as ServiceAccountKey : null,
    });
  } else {
    const root = setting || join(dataDir, 'media');
    // The folder store's links are checked by this server: one secret per folder, kept beside it
    const secretFile = join(root, '.link-secret');
    mkdirSync(root, { recursive: true });
    if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32), { mode: 0o600 });
    configured = new FolderStore(root, readFileSync(secretFile));
  }
  return configured;
}

/** Tests: use this store (null: configure again from the environment). */
export function useMediaStore(store: ObjectStore | null): void {
  configured = store;
}
