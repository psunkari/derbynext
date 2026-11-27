// A small stand-in for Cloud Storage, for tests: the JSON API calls GcsStore
// makes (upload, read, delete, list), and V4 signed links, whose signatures it
// checks with the service account's public key as Cloud Storage does.

import { createPublicKey, createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { v4Canonical } from '../src/media/object-store.ts';

export interface GcsStandIn {
  endpoint: string;
  bucket: string;
  /** The service account key file's contents (for GcsStore). */
  key: { client_email: string; private_key: string };
  objects: Map<string, { data: Buffer; contentType: string }>;
  /** Signed-link requests refused, with why. */
  refusals: string[];
  close(): Promise<void>;
}

export async function startGcsStandIn(bucket = 'derbynext-test'): Promise<GcsStandIn> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub: KeyObject = createPublicKey(publicKey.export({ format: 'pem', type: 'spki' }));
  const objects = new Map<string, { data: Buffer; contentType: string }>();
  const refusals: string[] = [];
  const email = 'derbynext@test-project.iam.gserviceaccount.com';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://stand-in');
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk as Buffer);
    const send = (status: number, data: Buffer | string, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(data);
    };
    const api = `/storage/v1/b/${bucket}/o`;
    if (req.method === 'POST' && url.pathname === `/upload${api}`) {
      objects.set(url.searchParams.get('name')!, { data: Buffer.concat(body), contentType: req.headers['content-type'] ?? '' });
      return send(200, '{}');
    }
    if (url.pathname.startsWith(`${api}/`)) {
      const name = decodeURIComponent(url.pathname.slice(api.length + 1));
      if (req.method === 'DELETE') return objects.delete(name) ? send(204, '') : send(404, '{}');
      const o = objects.get(name);
      return o ? send(200, o.data, o.contentType) : send(404, '{}');
    }
    if (req.method === 'GET' && url.pathname === api) {
      const prefix = url.searchParams.get('prefix') ?? '';
      return send(200, JSON.stringify({ items: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }));
    }
    // A signed link: /<bucket>/<object>?X-Goog-…
    if (req.method === 'GET' && url.pathname.startsWith(`/${bucket}/`)) {
      const name = url.pathname.slice(bucket.length + 2).split('/').map(decodeURIComponent).join('/');
      const query = Object.fromEntries(url.searchParams);
      const refuse = (why: string) => { refusals.push(why); send(403, why, 'text/plain'); };
      if (!query['X-Goog-Signature']) return refuse('unsigned');
      const date = query['X-Goog-Date'] ?? '';
      const when = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), +date.slice(9, 11), +date.slice(11, 13), +date.slice(13, 15));
      if (Date.now() > when + Number(query['X-Goog-Expires']) * 1000) return refuse('expired');
      if (!query['X-Goog-Credential']?.startsWith(`${email}/`)) return refuse('credential');
      const { stringToSign } = v4Canonical(req.headers.host ?? '', bucket, name, query);
      const good = createVerify('RSA-SHA256').update(stringToSign).verify(pub, Buffer.from(query['X-Goog-Signature'], 'hex'));
      if (!good) return refuse('signature');
      const o = objects.get(name);
      return o ? send(200, o.data, o.contentType) : send(404, 'no such object', 'text/plain');
    }
    send(404, '{}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    key: { client_email: email, private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string },
    objects,
    refusals,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
