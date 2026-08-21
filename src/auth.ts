import * as oauth from 'oauth4webapi';
import type { Env } from './types';

/**
 * Scopes this app asks for.
 *
 *   openid profile email  – identify the person
 *   *:read                – read across the engine
 *   briefs:assemble       – not read-shaped, so *:read does not cover it
 *   events:emit           – this CRM writes back (new contacts, status
 *                           changes, dated notes all land as engine events)
 *
 * Deliberately NOT requested: users:manage, system:config, tokens:manage,
 * types:register. A CRM has no business holding them.
 */
export const SCOPES = 'openid profile email *:read briefs:assemble events:emit';

/** Discovery is cached per isolate — the document is stable. */
let discoveryPromise: Promise<oauth.AuthorizationServer> | null = null;

export function getAuthorizationServer(env: Env): Promise<oauth.AuthorizationServer> {
  if (!discoveryPromise) {
    const issuer = new URL(env.OIDC_ISSUER);
    discoveryPromise = oauth
      .discoveryRequest(issuer, { algorithm: 'oidc' })
      .then((response) => oauth.processDiscoveryResponse(issuer, response))
      .catch((err) => {
        discoveryPromise = null; // let the next request retry
        throw err;
      });
  }
  return discoveryPromise;
}

export function getClient(env: Env): oauth.Client {
  return { client_id: env.OIDC_CLIENT_ID };
}

export function getClientAuth(env: Env): oauth.ClientAuth {
  // Discovery advertises client_secret_basic; the secret comes from the
  // environment and is never hard-coded.
  return oauth.ClientSecretBasic(env.OIDC_CLIENT_SECRET);
}

/** The app's public origin, used to build an exact-match redirect_uri. */
export function baseUrl(env: Env, request: Request): string {
  if (env.APP_BASE_URL) return env.APP_BASE_URL.replace(/\/$/, '');
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

export function redirectUri(env: Env, request: Request): string {
  return `${baseUrl(env, request)}/auth/callback`;
}
