import type { Env } from './types';

/** The token expired or was revoked — the person must sign in again. */
export class AuthExpiredError extends Error {
  constructor(message = 'Engine rejected the access token') {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

/** This person's role does not permit this tool. Degrade the panel, not the page. */
export class ScopeDeniedError extends Error {
  constructor(
    public readonly tool: string,
    message: string,
  ) {
    super(message);
    this.name = 'ScopeDeniedError';
  }
}

/** The engine took the call and refused it on its own terms (bad slug, etc). */
export class ToolError extends Error {
  constructor(
    public readonly tool: string,
    message: string,
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

let rpcId = 0;

async function rpc(env: Env, accessToken: string, method: string, params?: unknown): Promise<any> {
  const response = await fetch(env.MCP_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      // The endpoint negotiates either shape; it answers plain JSON for these.
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });

  if (response.status === 401) throw new AuthExpiredError();
  if (response.status === 403) throw new ScopeDeniedError(String(method), 'Engine denied the call');
  if (!response.ok) {
    throw new Error(`Engine returned HTTP ${response.status} for ${method}`);
  }

  const payload = await readJsonRpc(response);
  if (payload.error) {
    const message = payload.error.message ?? 'JSON-RPC error';
    if (isAuthMessage(message)) throw new AuthExpiredError(message);
    if (isScopeMessage(message)) throw new ScopeDeniedError(String(method), message);
    throw new Error(message);
  }
  return payload.result;
}


/**
 * The endpoint answers plain JSON today, but we advertise `text/event-stream`
 * in Accept, so honour it if it ever streams: take the last `data:` frame,
 * which is the JSON-RPC response.
 */
async function readJsonRpc(response: Response): Promise<any> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    return (await response.json()) as any;
  }
  const body = await response.text();
  const frames = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (!frames.length) throw new Error('Engine returned an empty event stream');
  return JSON.parse(frames[frames.length - 1]);
}

function isScopeMessage(text: string): boolean {
  return /forbidden|missing[_ ]scope|scope|not permitted|permission|denied|unauthorized_tool/i.test(
    text,
  );
}

function isAuthMessage(text: string): boolean {
  return /invalid[_ ]token|token[_ ]expired|expired[_ ]token|revoked|unauthenticated/i.test(text);
}

/**
 * Call one MCP tool. The engine reports tool-level failures as
 * `isError: true` with the message in the text content, so both the
 * transport error and the in-band error are funnelled through the same
 * exception types.
 */
export async function callTool<T = any>(
  env: Env,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const result = await rpc(env, accessToken, 'tools/call', { name, arguments: args });
  const text: string = result?.content?.[0]?.text ?? '';

  if (result?.isError) {
    if (isAuthMessage(text)) throw new AuthExpiredError(text);
    if (isScopeMessage(text)) throw new ScopeDeniedError(name, text);
    throw new ToolError(name, text || `${name} failed`);
  }

  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

/* ------------------------------------------------------------- discovery */

export interface EngineProbe {
  engine: { key: string; display_name: string; org: string; mode: string };
  abilities: string[];
  ability_count: number;
}

/**
 * probe-tool returns the ability list THIS token actually holds — which is
 * bounded by the signed-in person's role, not by the scopes we asked for.
 * Every capability decision in the UI keys off this, never off SCOPES.
 */
export async function probe(env: Env, accessToken: string): Promise<EngineProbe> {
  return callTool<EngineProbe>(env, accessToken, 'probe-tool');
}

export async function listTools(env: Env, accessToken: string): Promise<string[]> {
  const result = await rpc(env, accessToken, 'tools/list');
  return (result?.tools ?? []).map((t: any) => t.name);
}

/** Ability check that understands the `*:read` wildcard. */
export function hasAbility(abilities: string[], needed: string): boolean {
  if (abilities.includes(needed)) return true;
  if (needed.endsWith(':read') && abilities.includes('*:read')) return true;
  return false;
}
