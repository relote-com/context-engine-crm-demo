import type { Env } from './types';
import { callTool, ScopeDeniedError, ToolError } from './mcp';
import { cached, invalidate } from './cache';

/**
 * A CRM contact IS a `person` entity in the engine.
 *
 * The engine already carries people, companies and account briefs, so the CRM
 * reads its own contacts out of that same graph rather than standing up a
 * parallel silo. Person frontmatter is `additionalProperties: true`, which is
 * what lets the CRM-specific fields ride along:
 *
 *   frontmatter.phone       "+1 555 0100"
 *   frontmatter.company     "Kestrel"
 *   frontmatter.crm_status  "lead"
 *   frontmatter.emails[0]   primary email (native person field)
 *
 * Status is ALSO mirrored into tags as `crm-status:<slug>`, because list-tool
 * can filter on a tag server-side but cannot project arbitrary frontmatter —
 * that mirror is what makes "filter by status" one call instead of N.
 */

export const CONTACT_TAG = 'crm-contact';

export const STATUSES = [
  { id: 'lead', label: 'Lead' },
  { id: 'in-talks', label: 'In Talks' },
  { id: 'proposal-sent', label: 'Proposal Sent' },
  { id: 'won', label: 'Won' },
  { id: 'lost', label: 'Lost' },
] as const;

export type StatusId = (typeof STATUSES)[number]['id'];

const STATUS_IDS = new Set(STATUSES.map((s) => s.id));
const statusTag = (id: string) => `crm-status:${id}`;
const NOTES_SECTION = '## CRM Notes';

/** Engine soft-delete / merge states — never shown in the contact list. */
const ARCHIVED_STATES = new Set(['archived', 'merged']);

export function isStatus(value: unknown): value is StatusId {
  return typeof value === 'string' && STATUS_IDS.has(value as StatusId);
}

export interface Note {
  at: string;
  text: string;
}

export interface Contact {
  slug: string;
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  status: StatusId;
  updated_at: string | null;
  url: string | null;
  /** False for a person the engine knows but who has not been added to the CRM. */
  in_crm: boolean;
  notes?: Note[];
}

/* -------------------------------------------------------------- mapping */

function tagsFor(status: StatusId, existing: string[] = []): string[] {
  const kept = existing.filter((t) => t !== CONTACT_TAG && !t.startsWith('crm-status:'));
  return [CONTACT_TAG, statusTag(status), ...kept];
}

function toContact(entity: any): Contact {
  const fm = entity.frontmatter ?? {};
  const fromTag = (fm.tags ?? [])
    .find((t: string) => t.startsWith('crm-status:'))
    ?.slice('crm-status:'.length);
  const status = isStatus(fm.crm_status) ? fm.crm_status : isStatus(fromTag) ? fromTag : 'lead';
  return {
    slug: entity.slug,
    name: fm.display_name ?? entity.slug,
    email: Array.isArray(fm.emails) && fm.emails.length ? fm.emails[0] : null,
    phone: fm.phone ?? null,
    company: fm.company ?? null,
    status,
    updated_at: fm.updated_at ?? entity.updated_at ?? null,
    url: entity.url ?? null,
    in_crm: (fm.tags ?? []).includes(CONTACT_TAG),
  };
}

/** Notes live as a dated bullet list under `## CRM Notes` in the person body. */
function parseNotes(body: string | undefined): Note[] {
  if (!body) return [];
  const section = body.split(/^##\s+CRM Notes\s*$/im)[1];
  if (!section) return [];
  const upToNextHeading = section.split(/^##\s+/m)[0];
  const notes: Note[] = [];
  for (const line of upToNextHeading.split('\n')) {
    const m = line.match(/^\s*-\s+\*\*(.+?)\*\*\s+—\s+([\s\S]+)$/);
    if (m) notes.push({ at: m[1].trim(), text: m[2].trim() });
  }
  return notes.reverse(); // newest first
}

/* ---------------------------------------------------------------- reads */

/** Hydrate one person into a contact. Cached — this is the N in the N+1. */
async function fetchContact(
  env: Env,
  token: string,
  sub: string,
  slug: string,
): Promise<Contact | null> {
  return cached(env, sub, `contact:${slug}`, 300, async () => {
    try {
      const entity = await callTool(env, token, 'entity-tool', {
        ref: `person::${slug}`,
        links: 'none',
      });
      return toContact(entity);
    } catch (err) {
      if (err instanceof ScopeDeniedError) throw err;
      return null; // archived or vanished between list and fetch
    }
  });
}

async function hydrate(
  env: Env,
  token: string,
  sub: string,
  slugs: string[],
): Promise<Contact[]> {
  const out: Contact[] = [];
  // Bounded concurrency: kind to the engine, still far faster than serial.
  const BATCH = 6;
  for (let i = 0; i < slugs.length; i += BATCH) {
    const batch = await Promise.all(
      slugs.slice(i, i + BATCH).map((s) => fetchContact(env, token, sub, s)),
    );
    for (const c of batch) if (c) out.push(c);
  }
  return out;
}

export async function listContacts(
  env: Env,
  token: string,
  sub: string,
  opts: { status?: string; q?: string } = {},
): Promise<Contact[]> {
  const { status, q } = opts;

  let slugs: string[];

  if (q && q.trim()) {
    // Let the engine do the matching — it has semantic + FTS over the graph,
    // which beats substring-matching a page of hydrated rows.
    const key = `search:${q.trim().toLowerCase()}`;
    const hits = await cached(env, sub, key, 120, () =>
      callTool(env, token, 'search-tool', {
        query: q.trim(),
        include: ['entities'],
        limit: 50,
      }),
    );
    slugs = (hits?.results ?? [])
      .filter((r: any) => r.type === 'person')
      .map((r: any) => r.slug ?? String(r.entity_ref ?? '').split('::')[1])
      .filter(Boolean);
  } else {
    // One indexed call: tag filter does the status narrowing server-side.
    const tag = status && isStatus(status) ? statusTag(status) : CONTACT_TAG;
    const key = `list:${tag}`;
    const page = await cached(env, sub, key, 120, () =>
      callTool(env, token, 'list-tool', {
        type: 'person',
        tag,
        limit: 200,
        fields: ['slug', 'tags', 'updated_at', 'review_status'],
      }),
    );
    // list-tool returns archived rows too (unlike search-tool, which hides
    // them by default). Archiving is the engine's soft delete, so a removed
    // contact must not come back in the list.
    slugs = (page?.entities ?? [])
      .filter((e: any) => !ARCHIVED_STATES.has(e.review_status))
      .map((e: any) => e.slug);
  }

  const contacts = await hydrate(env, token, sub, [...new Set(slugs)]);

  // Search deliberately spans the whole person graph, not just the CRM: the
  // engine already knows people from meetings and account briefs, and finding
  // one in order to add them is the point. Non-CRM hits come back flagged
  // `in_crm: false` so the UI can offer to add them rather than pretending
  // they are already in the pipeline.
  //
  // Status is a CRM concept, so a status filter narrows to CRM contacts only.
  const filtered =
    q && status && isStatus(status)
      ? contacts.filter((c) => c.in_crm && c.status === status)
      : contacts;

  return filtered.sort((a, b) => {
    if (a.in_crm !== b.in_crm) return a.in_crm ? -1 : 1; // your pipeline first
    return (b.updated_at ?? '').localeCompare(a.updated_at ?? '');
  });
}

export async function getContact(
  env: Env,
  token: string,
  sub: string,
  slug: string,
): Promise<Contact | null> {
  return cached(env, sub, `detail:${slug}`, 120, async () => {
    const entity = await callTool(env, token, 'entity-tool', {
      ref: `person::${slug}`,
      links: 'none',
    });
    if (!entity) return null;
    return { ...toContact(entity), notes: parseNotes(entity.body) };
  });
}

/* --------------------------------------------------------------- writes */

export interface ContactInput {
  name: string;
  email?: string | null;
  phone?: string | null;
  company?: string | null;
  status?: StatusId;
}

/**
 * Derive a slug the way the engine does — lowercase ASCII, diacritics folded,
 * runs of anything else collapsed to a hyphen.
 */
function slugify(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200);
  return base || 'contact';
}

async function fetchRaw(env: Env, token: string, slug: string): Promise<any | null> {
  try {
    return await callTool(env, token, 'entity-tool', { ref: `person::${slug}`, links: 'none' });
  } catch {
    return null;
  }
}

/**
 * Pick the slug a new contact should land on.
 *
 * Archiving is the engine's delete and it is one-way over MCP: `review-tool`
 * only confirms *provisional* entities, and a `review_status` patch is
 * refused outright. So a name that collides with an archived person must get
 * a fresh slug, or the "new" contact would be created already-deleted and
 * never appear in any listing.
 *
 * A collision with a *live* person is different and desirable: adding someone
 * the engine already knows attaches CRM fields to them rather than forking a
 * duplicate of a record that already has meetings and briefs hanging off it.
 */
async function resolveSlug(env: Env, token: string, name: string): Promise<string> {
  const base = slugify(name);
  for (let i = 0; i < 25; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`;
    const existing = await fetchRaw(env, token, candidate);
    if (!existing) return candidate; // free
    if (!ARCHIVED_STATES.has(existing.frontmatter?.review_status)) return candidate; // live: adopt
  }
  throw new ToolError('add-person-tool', `Could not find a free slug for "${name}"`);
}

export async function createContact(
  env: Env,
  token: string,
  sub: string,
  input: ContactInput,
): Promise<Contact> {
  const status: StatusId = input.status && isStatus(input.status) ? input.status : 'lead';
  const slug = await resolveSlug(env, token, input.name);

  await callTool(env, token, 'add-person-tool', {
    display_name: input.name,
    slug,
    role: 'external',
    tags: tagsFor(status),
    ...(input.email ? { emails: [input.email] } : {}),
    body: `${NOTES_SECTION}\n`,
  });

  // add-person-tool has no phone/company/status args — the CRM fields go on
  // as a frontmatter patch, which person's schema allows.
  const patch: Record<string, unknown> = { crm_status: status };
  if (input.phone) patch.phone = input.phone;
  if (input.company) patch.company = input.company;
  await callTool(env, token, 'update-entity-tool', { type: 'person', slug, frontmatter: patch });

  await invalidate(env, sub);
  return (await getContact(env, token, sub, slug))!;
}

export async function updateContact(
  env: Env,
  token: string,
  sub: string,
  slug: string,
  patch: Partial<ContactInput>,
): Promise<Contact> {
  const current = await callTool(env, token, 'entity-tool', {
    ref: `person::${slug}`,
    links: 'none',
  });
  const fm = current?.frontmatter ?? {};

  const frontmatter: Record<string, unknown> = {};
  if (patch.name !== undefined) frontmatter.display_name = patch.name;
  if (patch.phone !== undefined) frontmatter.phone = patch.phone || null;
  if (patch.company !== undefined) frontmatter.company = patch.company || null;
  if (patch.email !== undefined) frontmatter.emails = patch.email ? [patch.email] : null;
  if (patch.status !== undefined && isStatus(patch.status)) {
    frontmatter.crm_status = patch.status;
    frontmatter.tags = tagsFor(patch.status, fm.tags ?? []);
  }

  await callTool(env, token, 'update-entity-tool', { type: 'person', slug, frontmatter });
  await invalidate(env, sub);
  return (await getContact(env, token, sub, slug))!;
}

export async function addNote(
  env: Env,
  token: string,
  sub: string,
  slug: string,
  text: string,
  when: Date = new Date(),
): Promise<Contact> {
  const stamp = when.toISOString().slice(0, 16).replace('T', ' ');
  // Collapse newlines so one note stays one parseable bullet.
  const oneLine = text.trim().replace(/\s*\n\s*/g, ' ');

  await callTool(env, token, 'append-to-entity-tool', {
    ref: `person::${slug}`,
    section: NOTES_SECTION,
    content: `- **${stamp}** — ${oneLine}`,
    create_section: true, // older people predate the CRM and have no such heading
  });

  await invalidate(env, sub);
  return (await getContact(env, token, sub, slug))!;
}

/**
 * Adopt a person who already exists in the engine (from an import, a meeting,
 * an account brief) into the CRM by tagging them.
 */
export async function adoptContact(
  env: Env,
  token: string,
  sub: string,
  slug: string,
  status: StatusId = 'lead',
): Promise<Contact> {
  const current = await callTool(env, token, 'entity-tool', {
    ref: `person::${slug}`,
    links: 'none',
  });
  await callTool(env, token, 'update-entity-tool', {
    type: 'person',
    slug,
    frontmatter: {
      crm_status: status,
      tags: tagsFor(status, current?.frontmatter?.tags ?? []),
    },
  });
  await invalidate(env, sub);
  return (await getContact(env, token, sub, slug))!;
}
