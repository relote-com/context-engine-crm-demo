import type { Env, Session, UserRecord, AuthTxn } from './types';

export const SESSION_COOKIE = 'crm_sid';
export const TXN_COOKIE = 'crm_txn';

const SESSION_TTL_SECONDS = 60 * 60 * 12; // 12h
const TXN_TTL_SECONDS = 60 * 10; // 10m — one login round-trip

function randomId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: { maxAge?: number; secure: boolean },
): string {
  const bits = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (opts.secure) bits.push('Secure');
  bits.push(`Max-Age=${opts.maxAge ?? 0}`);
  return bits.join('; ');
}

/* ---------------------------------------------------------------- sessions */

export async function createSession(
  env: Env,
  sub: string,
  accessToken: string,
  expiresInSeconds: number | undefined,
): Promise<Session> {
  const session: Session = {
    id: randomId(),
    sub,
    access_token: accessToken,
    access_token_expires_at: expiresInSeconds ? Date.now() + expiresInSeconds * 1000 : null,
    created_at: Date.now(),
  };
  // The session must not outlive the token it carries.
  const ttl = expiresInSeconds
    ? Math.min(SESSION_TTL_SECONDS, Math.max(60, expiresInSeconds))
    : SESSION_TTL_SECONDS;
  await env.CRM_KV.put(`session:${session.id}`, JSON.stringify(session), {
    expirationTtl: ttl,
  });
  return session;
}

export async function getSession(env: Env, sid: string | undefined): Promise<Session | null> {
  if (!sid) return null;
  const raw = await env.CRM_KV.get(`session:${sid}`);
  if (!raw) return null;
  const session = JSON.parse(raw) as Session;
  // Treat a locally-known-expired token as no session rather than letting the
  // engine 401 us later — same destination, one less round trip.
  if (session.access_token_expires_at && session.access_token_expires_at <= Date.now()) {
    await destroySession(env, sid);
    return null;
  }
  return session;
}

export async function destroySession(env: Env, sid: string): Promise<void> {
  await env.CRM_KV.delete(`session:${sid}`);
}

/* ------------------------------------------------------------------- users */

/**
 * Upsert the local user, keyed on `sub`. The KV key IS the index — `sub` is
 * the only thing we look a user up by, and it is stable for the life of the
 * account in a way the email address is not.
 */
export async function upsertUser(
  env: Env,
  sub: string,
  name: string | null,
  email: string | null,
): Promise<UserRecord> {
  const key = `user:${sub}`;
  const existing = await env.CRM_KV.get(key);
  const now = new Date().toISOString();
  const record: UserRecord = existing
    ? { ...(JSON.parse(existing) as UserRecord), name, email, last_seen_at: now }
    : { sub, name, email, first_seen_at: now, last_seen_at: now };
  await env.CRM_KV.put(key, JSON.stringify(record));
  return record;
}

export async function getUser(env: Env, sub: string): Promise<UserRecord | null> {
  const raw = await env.CRM_KV.get(`user:${sub}`);
  return raw ? (JSON.parse(raw) as UserRecord) : null;
}

/* ------------------------------------------------------ in-flight auth txn */

export async function putAuthTxn(env: Env, txn: AuthTxn): Promise<string> {
  const id = randomId();
  await env.CRM_KV.put(`txn:${id}`, JSON.stringify(txn), { expirationTtl: TXN_TTL_SECONDS });
  return id;
}

export async function takeAuthTxn(env: Env, id: string | undefined): Promise<AuthTxn | null> {
  if (!id) return null;
  const raw = await env.CRM_KV.get(`txn:${id}`);
  if (!raw) return null;
  await env.CRM_KV.delete(`txn:${id}`); // single use
  return JSON.parse(raw) as AuthTxn;
}
