import type { Env } from './types';

/**
 * KV-backed read cache. Every MCP call is a live request against the engine
 * and shows up in its audit log, so reads are cached and only invalidated on
 * write. Keys are namespaced per `sub`: two people signing into this app can
 * hold different abilities and therefore see different data.
 */

const VERSION_KEY = (sub: string) => `cachever:${sub}`;

async function version(env: Env, sub: string): Promise<string> {
  return (await env.CRM_KV.get(VERSION_KEY(sub))) ?? '0';
}

/** Bump the namespace version — invalidates every cached read for this user. */
export async function invalidate(env: Env, sub: string): Promise<void> {
  const next = String(Number(await version(env, sub)) + 1);
  await env.CRM_KV.put(VERSION_KEY(sub), next);
}

export async function cached<T>(
  env: Env,
  sub: string,
  key: string,
  ttlSeconds: number,
  produce: () => Promise<T>,
): Promise<T> {
  const full = `cache:${sub}:${await version(env, sub)}:${key}`;
  const hit = await env.CRM_KV.get(full);
  if (hit !== null) return JSON.parse(hit) as T;

  const value = await produce();
  // KV requires a 60s floor on expirationTtl.
  await env.CRM_KV.put(full, JSON.stringify(value), {
    expirationTtl: Math.max(60, ttlSeconds),
  });
  return value;
}
