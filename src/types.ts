export interface Env {
  ASSETS: Fetcher;
  CRM_KV: KVNamespace;
  OIDC_ISSUER: string;
  OIDC_CLIENT_ID: string;
  OIDC_CLIENT_SECRET: string;
  MCP_ENDPOINT: string;
  APP_BASE_URL: string;
}

/** The local user record. Keyed on the `sub` claim, never on email. */
export interface UserRecord {
  sub: string;
  name: string | null;
  email: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

/** Server-side session. Holds the access token used for MCP in part 2. */
export interface Session {
  id: string;
  sub: string;
  access_token: string;
  /** Epoch ms. Absent when the engine returns no expires_in. */
  access_token_expires_at: number | null;
  created_at: number;
}

/** Transient state for one in-flight authorization request. */
export interface AuthTxn {
  state: string;
  nonce: string;
  code_verifier: string;
  redirect_uri: string;
  return_to: string;
}
