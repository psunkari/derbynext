// "Sign in with Google" (OpenID Connect, authorization code flow) for the
// hosted version. Needs DERBYNEXT_GOOGLE_CLIENT_ID and
// DERBYNEXT_GOOGLE_CLIENT_SECRET (a Google OAuth client; step 7). Google's
// addresses can be replaced (DERBYNEXT_GOOGLE_AUTH_URL, _TOKEN_URL,
// _JWKS_URL, _ISSUER) so tests can stand in for Google.
//
// The ID token Google returns is checked here: its signature (Google's
// published keys), issuer, audience (our client), expiry, the nonce we sent,
// and that the email is verified.

import { createPublicKey, type JsonWebKey, randomBytes, verify } from 'node:crypto';

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  authUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  issuers: string[];
}

export function googleConfig(env: NodeJS.ProcessEnv = process.env): GoogleConfig | null {
  const clientId = env.DERBYNEXT_GOOGLE_CLIENT_ID;
  const clientSecret = env.DERBYNEXT_GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return {
    clientId, clientSecret,
    authUrl: env.DERBYNEXT_GOOGLE_AUTH_URL ?? 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: env.DERBYNEXT_GOOGLE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token',
    jwksUrl: env.DERBYNEXT_GOOGLE_JWKS_URL ?? 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: env.DERBYNEXT_GOOGLE_ISSUER ? [env.DERBYNEXT_GOOGLE_ISSUER] : ['https://accounts.google.com', 'accounts.google.com'],
  };
}

export const newState = () => randomBytes(24).toString('base64url');

/** Where to send the browser to sign in with Google. */
export function authorizationUrl(cfg: GoogleConfig, redirectUri: string, state: string, nonce: string): string {
  const url = new URL(cfg.authUrl);
  url.search = new URLSearchParams({
    client_id: cfg.clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: 'openid email profile', state, nonce, prompt: 'select_account',
  }).toString();
  return url.href;
}

export interface GoogleIdentity { sub: string; email: string; name: string }

/** Trades the code Google sent back for the person's verified identity; throws if anything doesn't check out. */
export async function identityFromCode(cfg: GoogleConfig, code: string, redirectUri: string, nonce: string): Promise<GoogleIdentity> {
  const res = await fetch(cfg.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Google's token endpoint answered ${res.status}`);
  const { id_token: idToken } = await res.json() as { id_token?: string };
  if (!idToken) throw new Error('No ID token from Google');
  return await verifyIdToken(cfg, idToken, nonce);
}

let keys: { url: string; at: number; keys: (JsonWebKey & { kid?: string })[] } | null = null;

async function signingKey(cfg: GoogleConfig, kid: string): Promise<JsonWebKey> {
  const fresh = keys && keys.url === cfg.jwksUrl && Date.now() - keys.at < 3600_000;
  let key = fresh ? keys!.keys.find((k) => k.kid === kid) : undefined;
  if (!key) {
    const res = await fetch(cfg.jwksUrl, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) throw new Error(`Google's keys answered ${res.status}`);
    keys = { url: cfg.jwksUrl, at: Date.now(), keys: ((await res.json()) as { keys: (JsonWebKey & { kid?: string })[] }).keys };
    key = keys.keys.find((k) => k.kid === kid);
  }
  if (!key) throw new Error('The ID token is signed with an unknown key');
  return key;
}

const part = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Record<string, unknown>;

export async function verifyIdToken(cfg: GoogleConfig, idToken: string, nonce: string): Promise<GoogleIdentity> {
  const [h, p, sig] = idToken.split('.');
  if (!h || !p || !sig) throw new Error('Not an ID token');
  const header = part(h);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Unexpected ID token signature');
  const key = createPublicKey({ key: await signingKey(cfg, header.kid), format: 'jwk' });
  if (!verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'))) throw new Error('Bad ID token signature');
  const claims = part(p);
  const now = Date.now() / 1000;
  if (!cfg.issuers.includes(String(claims.iss))) throw new Error('ID token from another issuer');
  const aud = claims.aud;
  if (!(aud === cfg.clientId || (Array.isArray(aud) && aud.includes(cfg.clientId)))) throw new Error('ID token for another client');
  if (typeof claims.exp !== 'number' || claims.exp < now - 60) throw new Error('Expired ID token');
  if (claims.nonce !== nonce) throw new Error('ID token for another sign-in');
  if (claims.email_verified !== true || typeof claims.email !== 'string') throw new Error('Google has no verified email for this account');
  if (typeof claims.sub !== 'string') throw new Error('ID token without a subject');
  return { sub: claims.sub, email: claims.email, name: typeof claims.name === 'string' ? claims.name : '' };
}
