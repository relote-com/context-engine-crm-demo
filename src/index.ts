import { Hono } from 'hono';
import * as oauth from 'oauth4webapi';
import type { Env, Session } from './types';
import {
  SCOPES,
  getAuthorizationServer,
  getClient,
  getClientAuth,
  redirectUri,
} from './auth';
import {
  SESSION_COOKIE,
  TXN_COOKIE,
  createSession,
  destroySession,
  getSession,
  getUser,
  parseCookies,
  putAuthTxn,
  serializeCookie,
  takeAuthTxn,
  upsertUser,
} from './session';
import { AuthExpiredError, ScopeDeniedError, ToolError, hasAbility, listTools, probe } from './mcp';
import { cached } from './cache';
import {
  STATUSES,
  adoptContact,
  addNote,
  createContact,
  getContact,
  isStatus,
  listContacts,
  updateContact,
} from './crm';

type Vars = { session: Session };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const isSecure = (c: { req: { url: string } }) => new URL(c.req.url).protocol === 'https:';

/* ----------------------------------------------------------------- auth */

app.get('/auth/login', async (c) => {
  const env = c.env;
  const as = await getAuthorizationServer(env);

  const code_verifier = oauth.generateRandomCodeVerifier();
  const code_challenge = await oauth.calculatePKCECodeChallenge(code_verifier);
  const state = oauth.generateRandomState();
  const nonce = oauth.generateRandomNonce();
  const uri = redirectUri(env, c.req.raw);

  const txnId = await putAuthTxn(env, {
    state,
    nonce,
    code_verifier,
    redirect_uri: uri,
    return_to: c.req.query('return_to') ?? '/',
  });

  const authUrl = new URL(as.authorization_endpoint!);
  authUrl.searchParams.set('client_id', env.OIDC_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', uri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', SCOPES);
  authUrl.searchParams.set('code_challenge', code_challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);

  c.header('Set-Cookie', serializeCookie(TXN_COOKIE, txnId, { maxAge: 600, secure: isSecure(c) }));
  return c.redirect(authUrl.toString(), 302);
});

app.get('/auth/callback', async (c) => {
  const env = c.env;
  const cookies = parseCookies(c.req.header('Cookie') ?? null);
  const txn = await takeAuthTxn(env, cookies[TXN_COOKIE]);
  if (!txn) {
    return c.redirect('/?error=' + encodeURIComponent('Login session expired — please try again'));
  }

  try {
    const as = await getAuthorizationServer(env);
    const client = getClient(env);

    // Verifies `state`, and rejects an authorization error response.
    const params = oauth.validateAuthResponse(as, client, new URL(c.req.url), txn.state);

    const response = await oauth.authorizationCodeGrantRequest(
      as,
      client,
      getClientAuth(env),
      params,
      txn.redirect_uri,
      txn.code_verifier,
    );

    // This is the step that verifies the id_token: JWKS signature, `iss`
    // exactly equal to the issuer, `aud` equal to our client_id, `exp` in the
    // future, and `nonce` matching what we sent. oauth4webapi does all of it
    // and throws rather than returning a partially-checked token.
    const tokens = await oauth.processAuthorizationCodeResponse(as, client, response, {
      expectedNonce: txn.nonce,
      requireIdToken: true,
    });

    const claims = oauth.getValidatedIdTokenClaims(tokens);
    if (!claims?.sub) throw new Error('id_token carried no sub claim');

    // Keyed on `sub`, not email.
    await upsertUser(
      env,
      claims.sub,
      typeof claims.name === 'string' ? claims.name : null,
      typeof claims.email === 'string' ? claims.email : null,
    );

    const session = await createSession(env, claims.sub, tokens.access_token, tokens.expires_in);

    c.header('Set-Cookie', serializeCookie(TXN_COOKIE, '', { maxAge: 0, secure: isSecure(c) }));
    c.header(
      'Set-Cookie',
      serializeCookie(SESSION_COOKIE, session.id, {
        maxAge: tokens.expires_in ?? 60 * 60 * 12,
        secure: isSecure(c),
      }),
      { append: true },
    );
    return c.redirect(txn.return_to.startsWith('/') ? txn.return_to : '/', 302);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Sign-in failed';
    return c.redirect('/?error=' + encodeURIComponent(message));
  }
});

app.post('/auth/logout', async (c) => {
  const cookies = parseCookies(c.req.header('Cookie') ?? null);
  if (cookies[SESSION_COOKIE]) await destroySession(c.env, cookies[SESSION_COOKIE]);
  c.header('Set-Cookie', serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: isSecure(c) }));
  return c.json({ ok: true });
});

/* ------------------------------------------------------------ api guard */

app.use('/api/*', async (c, next) => {
  const cookies = parseCookies(c.req.header('Cookie') ?? null);
  const session = await getSession(c.env, cookies[SESSION_COOKIE]);
  if (!session) return c.json({ error: 'unauthenticated' }, 401);
  c.set('session', session);
  await next();
});

/** Turns the two expected failures into responses the UI knows how to act on. */
app.onError((err, c) => {
  if (err instanceof AuthExpiredError) {
    return c.json({ error: 'unauthenticated', message: err.message }, 401);
  }
  if (err instanceof ScopeDeniedError) {
    return c.json({ error: 'scope_denied', tool: err.tool, message: err.message }, 403);
  }
  if (err instanceof ToolError) {
    return c.json({ error: 'engine_error', tool: err.tool, message: err.message }, 400);
  }
  console.error(err);
  return c.json({ error: 'internal', message: err.message }, 500);
});

/* ---------------------------------------------------------------- api */

app.get('/api/me', async (c) => {
  const session = c.get('session');
  const user = await getUser(c.env, session.sub);

  // The ability list is what the UI builds itself from — not the scopes we
  // asked for. Cached because it does not change within a session.
  const engine = await cached(c.env, session.sub, 'probe', 300, async () => {
    const p = await probe(c.env, session.access_token);
    let tools: string[] = [];
    try {
      tools = await listTools(c.env, session.access_token);
    } catch {
      tools = [];
    }
    return { ...p, tools };
  });

  const abilities: string[] = engine.abilities ?? [];
  const tools: string[] = engine.tools ?? [];
  const can = (ability: string, tool: string) =>
    hasAbility(abilities, ability) && (tools.length === 0 || tools.includes(tool));

  return c.json({
    user,
    engine: engine.engine,
    abilities,
    statuses: STATUSES,
    capabilities: {
      read_contacts: can('entities:read', 'entity-tool'),
      search: can('entities:read', 'search-tool'),
      create_contacts: can('events:emit', 'add-person-tool'),
      edit_contacts: can('events:emit', 'update-entity-tool'),
      add_notes: can('events:emit', 'append-to-entity-tool'),
    },
  });
});

app.get('/api/contacts', async (c) => {
  const session = c.get('session');
  const contacts = await listContacts(c.env, session.access_token, session.sub, {
    status: c.req.query('status') ?? undefined,
    q: c.req.query('q') ?? undefined,
  });
  return c.json({ contacts });
});

app.get('/api/contacts/:slug', async (c) => {
  const session = c.get('session');
  const contact = await getContact(c.env, session.access_token, session.sub, c.req.param('slug'));
  if (!contact) return c.json({ error: 'not_found' }, 404);
  return c.json({ contact });
});

app.post('/api/contacts', async (c) => {
  const session = c.get('session');
  const body = await c.req.json<any>();
  if (!body?.name || typeof body.name !== 'string' || !body.name.trim()) {
    return c.json({ error: 'invalid', message: 'Name is required' }, 400);
  }
  const contact = await createContact(c.env, session.access_token, session.sub, {
    name: body.name.trim(),
    email: body.email ?? null,
    phone: body.phone ?? null,
    company: body.company ?? null,
    status: isStatus(body.status) ? body.status : 'lead',
  });
  return c.json({ contact }, 201);
});

app.patch('/api/contacts/:slug', async (c) => {
  const session = c.get('session');
  const body = await c.req.json<any>();
  const contact = await updateContact(
    c.env,
    session.access_token,
    session.sub,
    c.req.param('slug'),
    body,
  );
  return c.json({ contact });
});

app.post('/api/contacts/:slug/notes', async (c) => {
  const session = c.get('session');
  const body = await c.req.json<any>();
  if (!body?.text || !String(body.text).trim()) {
    return c.json({ error: 'invalid', message: 'Note text is required' }, 400);
  }
  const contact = await addNote(
    c.env,
    session.access_token,
    session.sub,
    c.req.param('slug'),
    String(body.text),
  );
  return c.json({ contact });
});

app.post('/api/contacts/:slug/adopt', async (c) => {
  const session = c.get('session');
  const body = await c.req.json<any>().catch(() => ({}));
  const contact = await adoptContact(
    c.env,
    session.access_token,
    session.sub,
    c.req.param('slug'),
    isStatus(body?.status) ? body.status : 'lead',
  );
  return c.json({ contact });
});

/* --------------------------------------------------------------- shell */

app.get('/api/session', async (c) => c.json({ ok: true }));

// Everything else is the SPA shell / static assets.
app.all('*', async (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
