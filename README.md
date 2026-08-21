# CRM Demo

A small CRM — contacts, a pipeline status, a search bar and dated conversation
notes — built on Cloudflare Workers, with **A Context Engine as the only
database**. There is no D1, no Postgres, no local store of CRM records.

People sign in with their own engine account, and the app then reads and writes
engine data **as them**: the access token returned by sign-in is the same token
used on every MCP call.

---

## How a contact is stored

A CRM contact **is a `person` entity** in the engine.

The engine already holds people, companies, meetings and account briefs, so the
CRM reads its contacts out of that existing graph rather than standing up a
parallel silo. `person` frontmatter is `additionalProperties: true`, which is
what lets the CRM fields ride along on the native type:

| CRM field | Where it lives on the `person` entity        |
| --------- | -------------------------------------------- |
| Name      | `display_name` (native)                       |
| Email     | `emails[0]` (native)                          |
| Phone     | `phone` (added)                               |
| Company   | `company` (added)                             |
| Status    | `crm_status` (added) **and** a `crm-status:<id>` tag |
| Notes     | dated bullets under a `## CRM Notes` heading in the body |

Two details worth knowing:

- **Status is mirrored into tags on purpose.** `list-tool` can filter on a tag
  server-side but cannot project arbitrary frontmatter, so the mirror is what
  makes "filter by status" one indexed call instead of fetching every contact
  and filtering in the app.
- **Contacts are tagged `crm-contact`.** That tag is the boundary between "a
  person the engine knows about" and "a contact in this CRM", so the CRM does
  not present the whole engine directory as your pipeline.

### Search spans the engine, the list does not

The contact list shows your pipeline — people tagged `crm-contact`. The **search
bar deliberately reaches past it**, into every person the engine knows from
meetings, account briefs and imports.

Those hits come back flagged `in_crm: false`, render as *In engine* rather than
a pipeline status, and carry an **Add to CRM** button. Adding one attaches the
CRM fields to that existing record instead of forking a duplicate of someone who
already has meetings and briefs hanging off them — so the CRM inherits the
engine's graph rather than starting from nothing.

A status filter narrows to CRM contacts only, since status is a CRM concept a
directory person does not have.

Notes are appended with `append-to-entity-tool`, which writes into one named
section without loading the body — so a contact's history can grow past what
would fit in a single read.

---

## Setup

This repo is deployment-agnostic — no engine, account or namespace is baked in.
Point it at your own Context Engine and Cloudflare account.

```bash
npm install
```

**1. Register an OIDC client** on your engine and note its issuer URL, client
id and client secret.

**2. Create the KV namespace** (sessions, the `sub`-keyed user record, and the
read cache):

```bash
npx wrangler kv namespace create CRM_KV
```

Paste the returned id into `wrangler.jsonc` over `<your-kv-namespace-id>`.

**3. Fill in `vars`** in `wrangler.jsonc` — `OIDC_ISSUER`, `OIDC_CLIENT_ID` and
`MCP_ENDPOINT` ship as placeholders.

**4. Provide the client secret.** Local dev reads it from `.dev.vars`
(gitignored):

```
OIDC_CLIENT_SECRET=...
```

For a deployment:

```bash
npx wrangler secret put OIDC_CLIENT_SECRET
```

**5. Run:**

```bash
npm run dev      # http://localhost:8787
npm run deploy
```

After the first deploy, set `APP_BASE_URL` to the deployed origin and redeploy,
so the redirect URI is pinned rather than derived from the request. Keep
`preview_urls: false` — a per-version preview origin cannot satisfy an
exact-match redirect URI.

### Redirect URIs to register

| Environment | URI |
| --- | --- |
| Deployed  | `https://<your-worker-origin>/auth/callback` |
| Local dev | `http://localhost:8787/auth/callback` |

Matched exactly — no wildcards, no trailing slash tolerance.

---

## Environment variables

| Name                 | Where                          | Value |
| -------------------- | ------------------------------ | ----- |
| `OIDC_CLIENT_SECRET` | **secret** — `wrangler secret put` / `.dev.vars` | the engine client secret; never hard-coded |
| `OIDC_ISSUER`        | `vars` in `wrangler.jsonc`     | your engine's issuer URL |
| `OIDC_CLIENT_ID`     | `vars`                         | your registered client id |
| `MCP_ENDPOINT`       | `vars`                         | your engine's MCP endpoint |
| `APP_BASE_URL`       | `vars`                         | the deployed origin. Empty = derive from the request (fine for dev) |
| `CRM_KV`             | KV binding                     | id from `wrangler kv namespace create` |

Nothing secret is read at runtime from anywhere but the Worker secret store
(or `.dev.vars` locally), and both are gitignored.

---

## Sign-in

`oauth4webapi` (Web Crypto native, so it runs on Workers unmodified) drives the
flow. Endpoints, signing keys and algorithms all come from the discovery
document; no path is hard-coded.

- Authorization code flow with **PKCE (S256)**, plus `state` and `nonce`, both
  generated per attempt and both verified on the way back.
- The `id_token` is verified by `processAuthorizationCodeResponse` with
  `requireIdToken: true` and `expectedNonce` — signature against the engine's
  JWKS, `iss` exactly equal to the issuer, `aud` equal to our client id, `exp`
  in the future, `nonce` matching what we sent. It throws rather than returning
  a partially-checked token.
- The in-flight `state`/`nonce`/`code_verifier` live in KV under a single-use,
  10-minute id held in an `HttpOnly` cookie — never in a readable cookie.
- The local user record is keyed on **`sub`**, never on email. The KV key
  `user:<sub>` *is* the index; email and name are refreshed from the claims on
  each sign-in.
- The app runs its own session (`crm_sid`, `HttpOnly`, `SameSite=Lax`, `Secure`
  over https). The access token is stored against the session, and the session
  is never allowed to outlive the token it carries.

### Scopes requested

```
openid profile email *:read briefs:assemble events:emit
```

`events:emit` is included because this CRM writes back — new contacts, status
changes and notes all land as engine events. No administrative scope is
requested: no `users:manage`, no `system:config`, no `tokens:manage`, no
`types:register`.

---

## Reading engine data

Every MCP call carries the access token from sign-in.

- **`probe-tool` runs first** and its ability list is what the UI is built
  from. The engine bounds each token by the signed-in person's role, so an
  admin and a viewer get different abilities from the same app — the requested
  scopes are never assumed to be the granted ones. `/api/me` returns a
  `capabilities` object derived from the probe, and the UI hides the "New
  contact" button, the edit fields and the note box accordingly.
- **`tools/list` is consulted** rather than trusting hard-coded names; a
  capability is only enabled if the ability *and* the tool are both present.

### The two expected failures

- **401** → `AuthExpiredError` → the API returns 401 and the UI sends the
  person back through sign-in. It never renders an empty dashboard that looks
  like "no contacts".
- **Scope denial** → `ScopeDeniedError` → the API returns 403 with the tool
  name, and the UI degrades that panel with an explanation. The page still
  renders.

Both are detected on the HTTP status *and* in the engine's in-band
`isError: true` responses, since MCP reports tool-level failures in the body.

### Caching

Reads are cached in KV, namespaced per `sub` (two people may see different
data), with a version counter that any write bumps — so a write invalidates
that user's cached reads immediately instead of waiting out a TTL. Contact
detail is cached 5 minutes, lists and searches 2 minutes, the probe 5 minutes.
Hydrating a list fans out at 6 concurrent `entity-tool` calls.

---

## Things the engine forced, that are worth knowing

- **`list-tool` returns archived rows** (unlike `search-tool`, which hides them
  by default), so the list filters `archived`/`merged` out explicitly.
  Otherwise deleted contacts come back.
- **Archiving is one-way over MCP.** `review-tool` only confirms *provisional*
  entities and a `review_status` patch is refused outright, so there is no
  un-archive. Creating a contact whose name collides with an archived person
  therefore allocates a fresh slug (`ada-lovelace-2`) — otherwise the "new"
  contact would be born deleted and never appear.
- **A collision with a *live* person is treated as adoption**, not duplication:
  adding someone the engine already knows attaches the CRM fields to that
  record rather than forking a second copy of someone who already has meetings
  and briefs hanging off them.

---

## Verifying against the engine

```bash
npx tsx scripts/verify-engine.ts
```

Runs the real `src/crm.ts` code paths against the live engine with an
in-memory stand-in for KV — discovery, create, notes, status filter, list,
search, adoption and archive — then puts everything back. 40 checks.
The adoption check borrows a real engine person and restores their original
tags afterwards.

It uses the admin `MCP_TOKEN` from `.env`, not a sign-in token, so it exercises
the data layer only. Each run leaves one archived `zz-verify-harness-*` record
behind, since the engine has no hard delete.

---

## Layout

```
src/index.ts     Hono routes: auth, /api, static shell
src/auth.ts      discovery, scopes, client + redirect URI
src/session.ts   KV sessions, sub-keyed users, single-use auth txns
src/mcp.ts       JSON-RPC client, probe, tools/list, the two failure types
src/crm.ts       contact <-> person entity mapping, notes, search
src/cache.ts     per-sub KV read cache with write invalidation
public/          UI (no build step)
```
