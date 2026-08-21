'use strict';

const state = {
  me: null,
  contacts: [],
  status: '',
  q: '',
  selected: null,
  degraded: new Set(), // panels the token could not feed
};

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/* ------------------------------------------------------------------ api */

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });

  // 401 — the token expired or was revoked. Send them back through sign-in
  // rather than showing an empty dashboard that looks like "no data".
  if (res.status === 401) {
    showSignIn('Your session with the engine ended. Please sign in again.');
    throw new Error('unauthenticated');
  }

  const body = await res.json().catch(() => ({}));

  // A scope denial is this person's role, not a bug. Degrade the panel.
  if (res.status === 403 && body.error === 'scope_denied') {
    const err = new Error(body.message || 'Not permitted');
    err.scopeDenied = true;
    err.tool = body.tool;
    throw err;
  }
  if (!res.ok) throw new Error(body.message || body.error || `Request failed (${res.status})`);
  return body;
}

/* --------------------------------------------------------------- render */

function statusLabel(id) {
  const s = (state.me?.statuses ?? []).find((x) => x.id === id);
  return s ? s.label : id;
}

function notice(kind, text) {
  return `<div class="notice ${kind}">${esc(text)}</div>`;
}

function renderNotices() {
  const out = [];
  if (!state.me?.capabilities?.create_contacts) {
    out.push(
      notice('warn', 'Your engine role is read-only, so adding and editing contacts is turned off.'),
    );
  }
  for (const msg of state.degraded) out.push(notice('warn', msg));
  $('notices').innerHTML = out.join('');
}

function renderFilters() {
  const chips = [{ id: '', label: 'All' }, ...(state.me?.statuses ?? [])];
  $('status-filters').innerHTML = chips
    .map(
      (s) =>
        `<button class="chip" data-status="${esc(s.id)}" aria-pressed="${
          state.status === s.id
        }">${esc(s.label)}</button>`,
    )
    .join('');
  for (const btn of $('status-filters').querySelectorAll('.chip')) {
    btn.onclick = () => {
      state.status = btn.dataset.status;
      renderFilters();
      loadContacts();
    };
  }
}

function renderRows() {
  const tbody = $('rows');
  const empty = $('empty');

  if (!state.contacts.length) {
    tbody.innerHTML = '';
    empty.classList.remove('hidden');
    empty.textContent = state.q
      ? `Nobody in the engine matches “${state.q}”.`
      : state.status
        ? `No contacts at status “${statusLabel(state.status)}”.`
        : 'No contacts yet. Add your first one to get started.';
    return;
  }

  empty.classList.add('hidden');
  const canAdopt = !!state.me?.capabilities?.edit_contacts;

  tbody.innerHTML = state.contacts
    .map(
      (c) => `
      <tr data-slug="${esc(c.slug)}" class="${c.in_crm ? '' : 'not-in-crm'}">
        <td class="name">${esc(c.name)}</td>
        <td>${esc(c.company ?? '—')}</td>
        <td>
          ${c.email ? `<div>${esc(c.email)}</div>` : ''}
          ${c.phone ? `<div class="sub">${esc(c.phone)}</div>` : ''}
          ${!c.email && !c.phone ? '<span class="sub">—</span>' : ''}
        </td>
        <td>${
          c.in_crm
            ? `<span class="badge ${esc(c.status)}">${esc(statusLabel(c.status))}</span>`
            : `<span class="badge directory">In engine</span>`
        }</td>
        <td class="sub">
          ${
            c.in_crm
              ? esc(c.updated_at ? c.updated_at.slice(0, 10) : '—')
              : canAdopt
                ? `<button class="btn adopt" data-adopt="${esc(c.slug)}">Add to CRM</button>`
                : '—'
          }
        </td>
      </tr>`,
    )
    .join('');

  for (const tr of tbody.querySelectorAll('tr')) {
    tr.onclick = () => openContact(tr.dataset.slug);
  }
  for (const btn of tbody.querySelectorAll('[data-adopt]')) {
    btn.onclick = async (e) => {
      e.stopPropagation(); // the row opens the drawer; the button does not
      btn.disabled = true;
      try {
        await api(`/api/contacts/${encodeURIComponent(btn.dataset.adopt)}/adopt`, {
          method: 'POST',
          body: JSON.stringify({ status: 'lead' }),
        });
        await loadContacts();
      } catch (err) {
        btn.disabled = false;
        $('notices').innerHTML = notice('error', err.message);
      }
    };
  }
}

/* --------------------------------------------------------------- drawer */

function closeDrawer() {
  state.selected = null;
  $('drawer-root').innerHTML = '';
}

function drawerShell(inner) {
  $('drawer-root').innerHTML = `<div class="overlay" id="overlay"><div class="drawer">${inner}</div></div>`;
  $('overlay').onclick = (e) => {
    if (e.target.id === 'overlay') closeDrawer();
  };
}

function statusOptions(selected) {
  return (state.me?.statuses ?? [])
    .map(
      (s) => `<option value="${esc(s.id)}" ${s.id === selected ? 'selected' : ''}>${esc(s.label)}</option>`,
    )
    .join('');
}

function openNewContact() {
  drawerShell(`
    <div class="drawer-head">
      <div><h2>New contact</h2><div class="sub">Saved to your engine as a person entity.</div></div>
      <span class="spacer"></span>
      <button class="btn ghost" id="close">Close</button>
    </div>
    <div id="form-error"></div>
    <div class="field"><label for="f-name">Name *</label><input id="f-name" autocomplete="off" /></div>
    <div class="grid2">
      <div class="field"><label for="f-email">Email</label><input id="f-email" type="email" autocomplete="off" /></div>
      <div class="field"><label for="f-phone">Phone</label><input id="f-phone" autocomplete="off" /></div>
    </div>
    <div class="grid2">
      <div class="field"><label for="f-company">Company</label><input id="f-company" autocomplete="off" /></div>
      <div class="field"><label for="f-status">Status</label><select id="f-status">${statusOptions('lead')}</select></div>
    </div>
    <div class="row-actions">
      <button class="btn primary" id="save">Add contact</button>
      <button class="btn" id="cancel">Cancel</button>
    </div>`);

  $('close').onclick = closeDrawer;
  $('cancel').onclick = closeDrawer;
  $('f-name').focus();

  $('save').onclick = async () => {
    const name = $('f-name').value.trim();
    if (!name) {
      $('form-error').innerHTML = notice('error', 'Name is required.');
      return;
    }
    $('save').disabled = true;
    try {
      const { contact } = await api('/api/contacts', {
        method: 'POST',
        body: JSON.stringify({
          name,
          email: $('f-email').value.trim() || null,
          phone: $('f-phone').value.trim() || null,
          company: $('f-company').value.trim() || null,
          status: $('f-status').value,
        }),
      });
      closeDrawer();
      await loadContacts();
      openContact(contact.slug);
    } catch (err) {
      $('save').disabled = false;
      $('form-error').innerHTML = notice('error', err.message);
    }
  };
}

async function openContact(slug) {
  state.selected = slug;
  drawerShell('<div class="empty">Loading…</div>');

  let contact;
  try {
    ({ contact } = await api(`/api/contacts/${encodeURIComponent(slug)}`));
  } catch (err) {
    if (err.message === 'unauthenticated') return;
    drawerShell(`<div class="empty">${esc(err.message)}</div>`);
    return;
  }

  const caps = state.me?.capabilities ?? {};
  // A person the engine knows but who is not in the CRM yet is shown read-only
  // behind a single "Add to CRM" action — editing pipeline fields on someone
  // who has no pipeline would be a lie.
  const canEdit = !!caps.edit_contacts && contact.in_crm;
  const canNote = !!caps.add_notes && contact.in_crm;
  const canAdopt = !!caps.edit_contacts && !contact.in_crm;

  drawerShell(`
    <div class="drawer-head">
      <div>
        <h2>${esc(contact.name)}</h2>
        <div class="sub">
          ${esc(contact.company ?? 'No company')}
          ${contact.url ? ` · <a class="linkout" href="${esc(contact.url)}" target="_blank" rel="noopener">Open in engine ↗</a>` : ''}
        </div>
      </div>
      <span class="spacer"></span>
      <button class="btn ghost" id="close">Close</button>
    </div>

    <div id="detail-error"></div>

    ${
      contact.in_crm
        ? ''
        : `<div class="notice warn">
             This person is already in your engine but is not in the CRM yet.
             ${canAdopt ? 'Add them to start tracking status and notes.' : ''}
           </div>
           ${canAdopt ? '<div class="row-actions" style="margin-top:0"><button class="btn primary" id="adopt">Add to CRM</button></div>' : ''}`
    }

    <div class="grid2">
      <div class="field"><label for="d-email">Email</label><input id="d-email" value="${esc(contact.email ?? '')}" ${canEdit ? '' : 'disabled'} /></div>
      <div class="field"><label for="d-phone">Phone</label><input id="d-phone" value="${esc(contact.phone ?? '')}" ${canEdit ? '' : 'disabled'} /></div>
    </div>
    <div class="grid2">
      <div class="field"><label for="d-company">Company</label><input id="d-company" value="${esc(contact.company ?? '')}" ${canEdit ? '' : 'disabled'} /></div>
      <div class="field"><label for="d-status">Status</label><select id="d-status" ${canEdit ? '' : 'disabled'}>${
        contact.in_crm ? statusOptions(contact.status) : '<option>Not in CRM</option>'
      }</select></div>
    </div>
    ${canEdit ? '<div class="row-actions"><button class="btn primary" id="save">Save changes</button></div>' : ''}

    <div class="section-title">Notes</div>
    ${
      canNote
        ? `<div class="field">
             <textarea id="note-text" placeholder="What did you discuss?"></textarea>
           </div>
           <div class="row-actions"><button class="btn" id="add-note">Add dated note</button></div>`
        : contact.in_crm
          ? notice('warn', 'Your role cannot write notes to the engine.')
          : ''
    }
    <div id="notes">${renderNotes(contact.notes)}</div>`);

  $('close').onclick = closeDrawer;

  if (canAdopt) {
    $('adopt').onclick = async () => {
      $('adopt').disabled = true;
      try {
        await api(`/api/contacts/${encodeURIComponent(slug)}/adopt`, {
          method: 'POST',
          body: JSON.stringify({ status: 'lead' }),
        });
        await loadContacts();
        openContact(slug);
      } catch (err) {
        $('adopt').disabled = false;
        $('detail-error').innerHTML = notice('error', err.message);
      }
    };
  }

  if (canEdit) {
    $('save').onclick = async () => {
      $('save').disabled = true;
      try {
        await api(`/api/contacts/${encodeURIComponent(slug)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            email: $('d-email').value.trim() || null,
            phone: $('d-phone').value.trim() || null,
            company: $('d-company').value.trim() || null,
            status: $('d-status').value,
          }),
        });
        await loadContacts();
        openContact(slug);
      } catch (err) {
        $('save').disabled = false;
        $('detail-error').innerHTML = notice('error', err.message);
      }
    };
  }

  if (canNote) {
    $('add-note').onclick = async () => {
      const text = $('note-text').value.trim();
      if (!text) return;
      $('add-note').disabled = true;
      try {
        const res = await api(`/api/contacts/${encodeURIComponent(slug)}/notes`, {
          method: 'POST',
          body: JSON.stringify({ text }),
        });
        $('note-text').value = '';
        $('notes').innerHTML = renderNotes(res.contact.notes);
        $('add-note').disabled = false;
        loadContacts();
      } catch (err) {
        $('add-note').disabled = false;
        $('detail-error').innerHTML = notice('error', err.message);
      }
    };
  }
}

function renderNotes(notes) {
  if (!notes || !notes.length) {
    return '<div class="empty" style="padding:24px 0">No notes yet.</div>';
  }
  return notes
    .map((n) => `<div class="note"><time>${esc(n.at)}</time><div>${esc(n.text)}</div></div>`)
    .join('');
}

/* ----------------------------------------------------------------- load */

let searchTimer;

async function loadContacts() {
  const params = new URLSearchParams();
  if (state.status) params.set('status', state.status);
  if (state.q) params.set('q', state.q);

  try {
    const { contacts } = await api(`/api/contacts?${params}`);
    state.contacts = contacts;
    state.degraded.delete('Contacts could not be read with your engine role.');
  } catch (err) {
    if (err.message === 'unauthenticated') return;
    if (err.scopeDenied) {
      state.contacts = [];
      state.degraded.add('Contacts could not be read with your engine role.');
    } else {
      $('notices').innerHTML = notice('error', err.message);
      return;
    }
  }
  renderNotices();
  renderRows();
}

function showSignIn(message) {
  $('app').classList.add('hidden');
  $('signin').classList.remove('hidden');
  $('signin-error').innerHTML = message ? notice('error', message) : '';
}

async function boot() {
  const urlError = new URLSearchParams(location.search).get('error');
  if (urlError) history.replaceState({}, '', location.pathname);

  let me;
  try {
    me = await api('/api/me');
  } catch {
    showSignIn(urlError);
    return;
  }

  state.me = me;
  $('signin').classList.add('hidden');
  $('app').classList.remove('hidden');

  $('engine-name').textContent = me.engine?.display_name ? `· ${me.engine.display_name}` : '';
  $('who').innerHTML = me.user
    ? `<strong>${esc(me.user.name ?? 'Signed in')}</strong>${esc(me.user.email ?? '')}`
    : '';

  $('new-contact').classList.toggle('hidden', !me.capabilities?.create_contacts);

  $('logout').onclick = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    location.href = '/';
  };

  $('search').oninput = (e) => {
    clearTimeout(searchTimer);
    state.q = e.target.value.trim();
    searchTimer = setTimeout(loadContacts, 250);
  };

  $('new-contact').onclick = openNewContact;

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDrawer();
  });

  renderFilters();
  renderNotices();
  await loadContacts();
}

boot();
