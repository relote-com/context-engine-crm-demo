/**
 * End-to-end check of the CRM data layer against the live engine.
 *
 * Exercises the real src/crm.ts code paths with an in-memory stand-in for KV,
 * so what runs here is what runs in the Worker. Creates a throwaway contact,
 * puts it through the full lifecycle, then archives it.
 *
 *   npx tsx scripts/verify-engine.ts
 */
import { readFileSync } from 'node:fs';
import type { Env } from '../src/types';
import { probe, listTools, callTool, hasAbility } from '../src/mcp';
import { invalidate } from '../src/cache';
import {
  adoptContact,
  listContacts,
  getContact,
  createContact,
  updateContact,
  addNote,
  STATUSES,
} from '../src/crm';

const envFile = Object.fromEntries(
  readFileSync('.env', 'utf8')
    .split('\n')
    .filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
);

const store = new Map<string, string>();
const kv = {
  get: async (k: string) => store.get(k) ?? null,
  put: async (k: string, v: string) => void store.set(k, v),
  delete: async (k: string) => void store.delete(k),
} as unknown as KVNamespace;

const env = {
  MCP_ENDPOINT: envFile.MCP_ENDPOINT,
  CRM_KV: kv,
} as unknown as Env;

const token = envFile.MCP_TOKEN;
const SUB = 'verify-harness';

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = '') {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
  ok ? pass++ : fail++;
}

const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

async function main() {
  console.log('\n== discovery ==');
  const p = await probe(env, token);
  check('probe-tool returns abilities', Array.isArray(p.abilities) && p.abilities.length > 0,
    `${p.ability_count} abilities on ${p.engine.display_name}`);

  const tools = await listTools(env, token);
  for (const t of ['entity-tool', 'list-tool', 'search-tool', 'add-person-tool',
                   'update-entity-tool', 'append-to-entity-tool', 'remove-person-tool']) {
    check(`tools/list advertises ${t}`, tools.includes(t));
  }
  check('hasAbility resolves *:read wildcard', hasAbility(p.abilities, 'entities:read'));
  check('hasAbility rejects an ability not held', !hasAbility(['entities:read'], 'events:emit'));

  console.log('\n== create ==');
  const name = 'Zz Verify Harness';
  const created = await createContact(env, token, SUB, {
    name,
    email: 'verify@example.com',
    phone: '+1 555 0199',
    company: 'Harness Industries',
    status: 'in-talks',
  });
  check('contact created', created.slug.startsWith(slugOf(name)), created.slug);
  check('new contact is flagged in_crm', created.in_crm === true);
  check('new contact is not archived (fresh slug past archived collisions)',
    created.status === 'in-talks' && !!created.updated_at, created.slug);
  check('name round-trips', created.name === name, created.name);
  check('email round-trips', created.email === 'verify@example.com', String(created.email));
  check('phone round-trips', created.phone === '+1 555 0199', String(created.phone));
  check('company round-trips', created.company === 'Harness Industries', String(created.company));
  check('status round-trips', created.status === 'in-talks', created.status);

  const slug = created.slug;

  console.log('\n== notes ==');
  await addNote(env, token, SUB, slug, 'First call — they want pricing for 40 seats.');
  const withTwo = await addNote(env, token, SUB, slug, 'Follow-up:\nsent the deck.');
  check('two notes stored', withTwo.notes?.length === 2, `${withTwo.notes?.length} notes`);
  check('notes are newest-first',
    withTwo.notes?.[0].text.startsWith('Follow-up:'), withTwo.notes?.[0].text ?? '');
  check('multi-line note collapsed to one bullet',
    withTwo.notes?.[0].text === 'Follow-up: sent the deck.', withTwo.notes?.[0].text ?? '');
  check('note carries a date stamp',
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(withTwo.notes?.[0].at ?? ''), withTwo.notes?.[0].at ?? '');

  console.log('\n== update + status filter ==');
  const moved = await updateContact(env, token, SUB, slug, { status: 'won', company: 'Harness Inc' });
  check('status updated', moved.status === 'won', moved.status);
  check('company updated', moved.company === 'Harness Inc', String(moved.company));
  check('notes survive an update', moved.notes?.length === 2, `${moved.notes?.length} notes`);

  const won = await listContacts(env, token, SUB, { status: 'won' });
  check('status filter finds it', won.some((c) => c.slug === slug), `${won.length} won`);
  const leads = await listContacts(env, token, SUB, { status: 'lead' });
  check('status filter excludes it', !leads.some((c) => c.slug === slug), `${leads.length} leads`);

  console.log('\n== list + search ==');
  const all = await listContacts(env, token, SUB, {});
  check('unfiltered list includes it', all.some((c) => c.slug === slug), `${all.length} contacts`);
  check('list is sorted newest-first',
    all.every((c, i) => i === 0 || (all[i - 1].updated_at ?? '') >= (c.updated_at ?? '')));

  const found = await listContacts(env, token, SUB, { q: 'Verify Harness' });
  check('search finds it', found.some((c) => c.slug === slug),
    found.map((c) => c.slug).join(', ') || 'no hits');

  console.log('\n== directory search + adoption ==');
  // Pick a real person the engine already knows who is NOT a CRM contact.
  const directory = await callTool(env, token, 'list-tool', {
    type: 'person',
    limit: 50,
    fields: ['slug', 'tags', 'review_status'],
  });
  const outsider = (directory.entities ?? []).find(
    (e: any) =>
      !(e.tags ?? []).includes('crm-contact') &&
      !['archived', 'merged'].includes(e.review_status),
  );

  if (!outsider) {
    check('engine has a non-CRM person to adopt', false, 'none found — skipping');
  } else {
    const hits = await listContacts(env, token, SUB, { q: outsider.slug.replace(/-/g, ' ') });
    const hit = hits.find((c) => c.slug === outsider.slug);
    check('search reaches beyond the CRM into the engine directory', !!hit, outsider.slug);
    check('non-CRM person is flagged in_crm:false', hit ? hit.in_crm === false : false);
    check('CRM contacts sort ahead of directory hits',
      hits.every((c, i) => i === 0 || !(hits[i - 1].in_crm === false && c.in_crm === true)));

    const adopted = await adoptContact(env, token, SUB, outsider.slug, 'lead');
    check('adoption puts them in the CRM', adopted.in_crm === true);
    check('adoption sets a status', adopted.status === 'lead', adopted.status);
    const leadsNow = await listContacts(env, token, SUB, { status: 'lead' });
    check('adopted person appears under the status filter',
      leadsNow.some((c) => c.slug === outsider.slug), `${leadsNow.length} leads`);

    // Put them back the way we found them.
    const raw = await callTool(env, token, 'entity-tool', {
      ref: `person::${outsider.slug}`,
      links: 'none',
    });
    await callTool(env, token, 'update-entity-tool', {
      type: 'person',
      slug: outsider.slug,
      frontmatter: {
        crm_status: null,
        tags: (raw.frontmatter.tags ?? []).filter(
          (t: string) => t !== 'crm-contact' && !t.startsWith('crm-status:'),
        ),
      },
    });
    await invalidate(env, SUB);
    const after = await getContact(env, token, SUB, outsider.slug);
    check('directory person restored to pre-CRM state', after?.in_crm === false);
  }

  console.log('\n== statuses ==');
  check('five statuses exposed', STATUSES.length === 5, STATUSES.map((s) => s.label).join(', '));

  console.log('\n== archive is a real delete ==');
  await callTool(env, token, 'remove-person-tool', {
    slug,
    reason: 'CRM verification harness run',
  });
  await invalidate(env, SUB);
  const afterArchive = await listContacts(env, token, SUB, {});
  check('archived contact leaves the list',
    !afterArchive.some((c) => c.slug === slug), `${afterArchive.length} remain`);
  const afterArchiveWon = await listContacts(env, token, SUB, { status: 'won' });
  check('archived contact leaves the status filter',
    !afterArchiveWon.some((c) => c.slug === slug), `${afterArchiveWon.length} won`);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('\nharness crashed:', e);
  process.exit(1);
});
