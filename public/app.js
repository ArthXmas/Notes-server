'use strict';
/*
 * Notes phone app. Served by the notes server itself and installed with "Add to Home Screen".
 * Everything is kept on the phone (localStorage) so notes can be captured offline,
 * then pushed and pulled through /api/sync whenever the server can be reached.
 */
(() => {
  // ---------------------------------------------------------------- storage
  const KEY = 'notes-app-v1';
  const blank = () => ({
    token: null, user: null, cursor: 0,
    notes: {},            // id -> note (server shape) + local flags: dirty, error
    listTypes: {},        // id -> list type
    priorities: {},       // id -> priority
    lastList: null, lastPri: null,
    lastSync: null,
  });
  let S = load();
  function load() {
    try { return Object.assign(blank(), JSON.parse(localStorage.getItem(KEY)) || {}); } catch { return blank(); }
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { console.warn('Could not save', e); }
  }

  // ---------------------------------------------------------------- helpers
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15);
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  }));
  const nowIso = () => new Date().toISOString();

  class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  async function api(method, path, body, { timeout = 15000 } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: { 'content-type': 'application/json', ...(S.token ? { authorization: 'Bearer ' + S.token } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
        cache: 'no-store',
      });
    } catch {
      throw new ApiError(0, "Can't reach the server. Check Tailscale is on.");
    } finally { clearTimeout(t); }
    let data = null;
    try { data = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      if (res.status === 401 && S.token && !path.startsWith('/api/auth')) signOut('Please sign in again.');
      throw new ApiError(res.status, (data && data.error) || `Server error (${res.status})`);
    }
    return data;
  }

  function ago(iso) {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (!isFinite(s)) return '';
    if (s < 60) return 'Just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    const d = Math.floor(s / 86400);
    if (d === 1) return 'Yesterday';
    if (d < 7) return d + 'd ago';
    return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }

  let toastTimer;
  function toast(msg) {
    $('toast-text').textContent = msg;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2600);
  }

  // ---------------------------------------------------------------- data views
  const lists = () => Object.values(S.listTypes).filter((l) => !l.deleted)
    .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name));
  const prios = () => Object.values(S.priorities).filter((p) => !p.deleted)
    .sort((a, b) => (a.rank - b.rank) || a.name.localeCompare(b.name));
  const visibleNotes = () => Object.values(S.notes).filter((n) => !n.deleted);
  const childrenOf = (id) => lists().filter((l) => l.parentId === id);
  const roots = () => { const ids = new Set(lists().map((l) => l.id)); return lists().filter((l) => !l.parentId || !ids.has(l.parentId)); };
  function listLabel(id) {
    const l = S.listTypes[id];
    if (!l) return 'No list';
    const p = l.parentId && S.listTypes[l.parentId];
    return p && !p.deleted ? `${p.name} › ${l.name}` : l.name;
  }
  // Options for a list dropdown: sections then their sub-sections, in order.
  function listOptions() {
    const out = [];
    const walk = (l, depth) => {
      out.push({ id: l.id, label: (depth ? '   '.repeat(depth) + '› ' : '') + l.name + (!depth && !l.joint ? ' (personal)' : '') });
      childrenOf(l.id).forEach((c) => walk(c, depth + 1));
    };
    roots().forEach((l) => walk(l, 0));
    return out;
  }
  function fillSelect(sel, options, value) {
    sel.innerHTML = options.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');
    if (value && options.some((o) => o.id === value)) sel.value = value;
  }
  const priColors = (p) => {
    // Soft background + readable text from the priority's colour.
    const base = (p && p.color) || '#8C96A3';
    return { bg: base + '22', fg: shade(base, -0.45), dot: base };
  };
  function shade(hex, amt) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return '#3F4A57';
    const n = parseInt(m[1], 16);
    const f = (c) => Math.max(0, Math.min(255, Math.round(c + (amt < 0 ? c * amt : (255 - c) * amt))));
    return '#' + [n >> 16, (n >> 8) & 255, n & 255].map(f).map((c) => c.toString(16).padStart(2, '0')).join('');
  }

  // ---------------------------------------------------------------- sync
  let syncing = null;
  let syncState = { status: 'idle', message: '' }; // idle | syncing | offline | error
  function pendingCount() { return Object.values(S.notes).filter((n) => n.dirty).length; }

  // If a sync is already running, queue one more run so changes made meanwhile go up too.
  let queued = null;
  function sync() {
    if (!S.token) return Promise.resolve();
    if (syncing) {
      if (!queued) queued = syncing.then(() => { queued = null; return sync(); });
      return queued;
    }
    syncing = (async () => {
      syncState = { status: 'syncing' };
      renderSync();
      try {
        // 1. Push local changes.
        const dirty = Object.values(S.notes).filter((n) => n.dirty);
        let needFull = false;
        for (let i = 0; i < dirty.length; i += 200) {
          const batch = dirty.slice(i, i + 200);
          const res = await api('POST', '/api/sync', {
            notes: batch.map((n) => ({
              id: n.id, text: n.text, listTypeId: n.listTypeId, priorityId: n.priorityId, done: n.done, deleted: n.deleted,
              createdAt: n.createdAt, updatedAt: n.updatedAt, baseVersion: n.version || 0,
            })),
          });
          for (const r of res.results) {
            const n = S.notes[r.id];
            if (!n) continue;
            const sent = batch.find((b) => b.id === r.id);
            const changedSince = sent && n.updatedAt !== sent.updatedAt; // edited again while pushing
            if (r.status === 'applied' || (r.status === 'conflict' && r.winner === 'client')) {
              n.version = r.version;
              if (!changedSince) { n.dirty = false; delete n.error; }
            } else if (r.status === 'conflict' && r.winner === 'server') {
              if (!changedSince) S.notes[r.id] = r.note;
            } else if (r.status === 'rejected') {
              n.dirty = false;
              n.error = r.error;
              needFull = true;
              toast("A change wasn't saved: " + r.error);
            }
          }
          save();
        }
        // 2. Pull everything that changed on the server.
        const since = needFull ? 0 : S.cursor;
        const d = await api('GET', '/api/sync?since=' + since);
        for (const lt of d.listTypes) S.listTypes[lt.id] = lt;
        for (const p of d.priorities) S.priorities[p.id] = p;
        for (const n of d.notes) {
          const local = S.notes[n.id];
          if (local && local.dirty) continue; // our newer edit goes up next time
          S.notes[n.id] = n;
        }
        for (const id of d.removedNoteIds) {
          if (S.notes[id] && !S.notes[id].dirty) delete S.notes[id];
        }
        // Tidy: forget deleted items that are fully synced.
        for (const [id, n] of Object.entries(S.notes)) if (n.deleted && !n.dirty) delete S.notes[id];
        for (const [id, l] of Object.entries(S.listTypes)) if (l.deleted) delete S.listTypes[id];
        for (const [id, p] of Object.entries(S.priorities)) if (p.deleted) delete S.priorities[id];
        S.cursor = d.cursor;
        S.lastSync = nowIso();
        save();
        syncState = { status: 'idle' };
      } catch (e) {
        syncState = { status: e.status === 0 ? 'offline' : 'error', message: e.message };
      } finally {
        syncing = null;
        renderAll();
      }
    })();
    return syncing;
  }

  function upsertLocal(note) {
    S.notes[note.id] = { ...note, dirty: true };
    delete S.notes[note.id].error;
    save();
    renderAll();
    return sync();
  }

  // ---------------------------------------------------------------- routing
  const screens = ['auth', 'home', 'lists', 'settings'];
  function route() {
    let r = (location.hash || '#home').slice(1);
    if (!S.token) r = 'auth';
    else if (!screens.includes(r) || r === 'auth') r = 'home';
    for (const s of screens) $('screen-' + s).hidden = s !== r;
    if (r === 'auth') renderAuth();
    if (r === 'home') renderHome();
    if (r === 'lists') renderLists();
    if (r === 'settings') renderSettings();
    window.scrollTo(0, 0);
  }
  const current = () => screens.find((s) => !$('screen-' + s).hidden);
  function renderAll() {
    renderSync();
    const c = current();
    if (c === 'home') renderHomeSelects();
    if (c === 'lists') renderLists();
    // Settings is redrawn only after its own actions, so a background sync never wipes a half-filled form.
  }

  // ---------------------------------------------------------------- sign in / setup
  let authMode = 'login';
  async function renderAuth() {
    $('auth-error').hidden = true;
    try {
      const st = await api('GET', '/api/auth/status');
      authMode = st.needsSetup ? 'setup' : 'login';
    } catch { authMode = 'login'; }
    const setup = authMode === 'setup';
    $('auth-title').textContent = setup ? 'Create the admin account' : 'Sign in';
    $('auth-intro').textContent = setup
      ? 'This server is new. The first account becomes the admin, who adds everyone else.'
      : 'Use the username and password your admin gave you.';
    $('field-display').hidden = !setup;
    $('auth-pass').autocomplete = setup ? 'new-password' : 'current-password';
    $('auth-submit').textContent = setup ? 'Create account' : 'Sign in';
  }
  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { username: $('auth-user').value.trim(), password: $('auth-pass').value };
    if (authMode === 'setup') body.displayName = $('auth-display').value.trim() || body.username;
    $('auth-submit').disabled = true;
    try {
      const r = await api('POST', authMode === 'setup' ? '/api/auth/register' : '/api/auth/login', body);
      const keepLast = S.user && S.user.id === r.user.id;
      if (!keepLast) S = blank();
      S.token = r.token; S.user = r.user;
      save();
      $('auth-pass').value = '';
      location.hash = '#home';
      route();
      await sync();
    } catch (err) {
      $('auth-error').textContent = err.message;
      $('auth-error').hidden = false;
    } finally { $('auth-submit').disabled = false; }
  });
  function signOut(msg) {
    const pending = pendingCount();
    if (msg === undefined && pending && !confirm(`${pending} note(s) haven't reached the server yet and will be lost. Sign out anyway?`)) return;
    S = blank();
    save();
    location.hash = '';
    route();
    if (msg) { $('auth-error').textContent = msg; $('auth-error').hidden = false; }
  }

  // ---------------------------------------------------------------- home
  function renderSync() {
    const el = $('sync-status');
    const pending = pendingCount();
    el.classList.toggle('offline', syncState.status === 'offline');
    el.classList.toggle('error', syncState.status === 'error');
    let label;
    if (syncState.status === 'syncing') label = 'Syncing…';
    else if (syncState.status === 'offline') label = 'Offline' + (pending ? ` · ${pending} waiting to sync` : '');
    else if (syncState.status === 'error') label = syncState.message || 'Sync problem';
    else label = pending ? `${pending} waiting to sync` : (S.lastSync ? 'Synced with server' : 'Connecting…');
    $('sync-label').textContent = label;
  }
  function renderHomeSelects() {
    const lo = listOptions();
    fillSelect($('list-sel'), lo.length ? lo : [{ id: '', label: 'No lists yet' }], $('list-sel').value || S.lastList);
    const po = prios().map((p) => ({ id: p.id, label: p.name }));
    const midDefault = po[Math.floor(po.length / 2)];
    fillSelect($('pri-sel'), po.length ? po : [{ id: '', label: 'None' }], $('pri-sel').value || S.lastPri || (midDefault && midDefault.id));
  }
  function renderHome() {
    renderSync();
    renderHomeSelects();
    updateSaveBtn();
  }
  function updateSaveBtn() { $('save-btn').disabled = !$('note-text').value.trim(); }
  $('note-text').addEventListener('input', updateSaveBtn);
  $('list-sel').addEventListener('change', () => { S.lastList = $('list-sel').value; save(); });
  $('pri-sel').addEventListener('change', () => { S.lastPri = $('pri-sel').value; save(); });
  $('capture').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('note-text').value.trim();
    if (!text) return;
    const t = nowIso();
    const listTypeId = $('list-sel').value || null;
    const priorityId = $('pri-sel').value || null;
    S.lastList = listTypeId; S.lastPri = priorityId;
    const id = uuid();
    const synced = upsertLocal({
      id, userId: S.user.id, author: S.user.displayName, text, listTypeId, priorityId,
      done: false, deleted: false, createdAt: t, updatedAt: t, version: 0,
    });
    $('note-text').value = '';
    updateSaveBtn();
    toast('Saved to ' + listLabel(listTypeId));
    synced.then(() => {
      if (S.notes[id] && S.notes[id].dirty) toast('Saved on this phone. It will sync when the server can be reached.');
    });
  });

  // ---------------------------------------------------------------- lists page
  const F = { q: '', owner: 'all', pri: new Set(), showDone: false, collapsed: new Set(JSON.parse(localStorage.getItem('notes-collapsed') || '[]')) };
  $('search').addEventListener('input', () => { F.q = $('search').value; renderLists(); });

  function renderChips() {
    const chip = (attrs, pressed, inner) => `<button type="button" class="chip" ${attrs} aria-pressed="${pressed}">${inner}</button>`;
    let h = [['all', 'All'], ['shared', 'Shared'], ['personal', 'Personal']]
      .map(([id, lab]) => chip(`data-owner="${id}"`, F.owner === id, lab)).join('');
    h += '<span class="chip-sep" aria-hidden="true"></span>';
    h += prios().map((p) => chip(`data-pri="${esc(p.id)}"`, F.pri.has(p.id), `<span class="dot" style="background:${esc(priColors(p).dot)}"></span>${esc(p.name)}`)).join('');
    h += chip('data-done="1"', F.showDone, 'Show done');
    $('chips').innerHTML = h;
  }
  $('chips').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.owner) F.owner = b.dataset.owner;
    if (b.dataset.pri) F.pri.has(b.dataset.pri) ? F.pri.delete(b.dataset.pri) : F.pri.add(b.dataset.pri);
    if (b.dataset.done) F.showDone = !F.showDone;
    renderLists();
  });

  function highlight(text, q) {
    if (!q) return esc(text);
    const lower = text.toLowerCase();
    let out = '', i = 0, j;
    while ((j = lower.indexOf(q, i)) !== -1) { out += esc(text.slice(i, j)) + '<mark>' + esc(text.slice(j, j + q.length)) + '</mark>'; i = j + q.length; }
    return out + esc(text.slice(i));
  }
  function noteRow(n, q) {
    const p = S.priorities[n.priorityId];
    const c = priColors(p);
    const status = n.error ? `<span class="failed"> · Not saved: ${esc(n.error)}</span>` : (n.dirty ? '<span class="pending"> · Waiting to sync</span>' : '');
    return `<div class="note${n.done ? ' done' : ''}" data-id="${esc(n.id)}">
      <button type="button" class="check" data-act="toggle" aria-label="${n.done ? 'Mark not done' : 'Mark done'}: ${esc(n.text.slice(0, 60))}">
        <span class="box"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg></span>
      </button>
      <button type="button" class="note-main" data-act="edit" aria-label="Edit note">
        <span class="note-text">${highlight(n.text, q)}</span>
        <span class="note-meta">${esc(n.author || '')}${n.author ? ' · ' : ''}${esc(ago(n.createdAt))}${status}</span>
      </button>
      ${p ? `<span class="pri" style="background:${esc(c.bg)};color:${esc(c.fg)}">${esc(p.name)}</span>` : ''}
    </div>`;
  }
  function renderLists() {
    renderChips();
    const q = F.q.trim().toLowerCase();
    const filtering = !!q || F.pri.size > 0 || F.owner !== 'all';
    const rank = (n) => (S.priorities[n.priorityId] ? S.priorities[n.priorityId].rank : 999);
    const match = (n) => (!q || n.text.toLowerCase().includes(q))
      && (F.pri.size === 0 || F.pri.has(n.priorityId))
      && (F.showDone || !n.done);
    const all = visibleNotes();
    const notesIn = (id) => all.filter((n) => n.listTypeId === id && match(n))
      .sort((a, b) => (a.done - b.done) || (rank(a) - rank(b)) || b.createdAt.localeCompare(a.createdAt));

    let total = 0;
    const blocks = [];
    const ownerOk = (l) => F.owner === 'all' || (F.owner === 'shared') === !!l.joint;
    // A sub-section, and its own sub-sections flattened beneath it.
    const subBlocks = (parent, prefix) => childrenOf(parent.id).flatMap((c) => {
      const ns = notesIn(c.id);
      const label = prefix ? prefix + ' › ' + c.name : c.name;
      const me = { label, ns };
      return [me, ...subBlocks(c, label)];
    });
    for (const l of roots()) {
      if (!ownerOk(l)) continue;
      const own = notesIn(l.id);
      const subs = subBlocks(l, '').filter((s) => !filtering || s.ns.length);
      const count = own.length + subs.reduce((a, s) => a + s.ns.length, 0);
      if (filtering && !count) continue;
      total += count;
      const open = filtering || !F.collapsed.has(l.id);
      let body = '';
      if (open) {
        body += own.map((n) => noteRow(n, q)).join('');
        if (!own.length && !subs.length) body += '<p class="none">No notes yet</p>';
        for (const s of subs) {
          body += `<div class="sub"><div class="sub-head"><span>${esc(s.label)}</span><span>${s.ns.length}</span></div>`;
          body += s.ns.length ? s.ns.map((n) => noteRow(n, q)).join('') : '<p class="none">No notes yet</p>';
          body += '</div>';
        }
      }
      blocks.push(`<section class="section">
        <button type="button" class="section-head" data-section="${esc(l.id)}" aria-expanded="${open}">
          <span class="name">${esc(l.name)}</span>
          <span class="tag ${l.joint ? 'shared' : 'personal'}">${l.joint ? 'Shared' : 'Personal'}</span>
          <span class="count">${count}</span>
          <svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </button>
        ${open ? `<div class="section-body">${body}</div>` : ''}
      </section>`);
    }
    // Notes with no list (or a list that was deleted) are only visible to their author.
    const unfiled = all.filter((n) => (!n.listTypeId || !S.listTypes[n.listTypeId]) && match(n));
    if (unfiled.length && F.owner !== 'shared') {
      total += unfiled.length;
      blocks.push(`<section class="section"><div class="section-head" style="cursor:default"><span class="name">Unfiled</span><span class="tag personal">Personal</span><span class="count">${unfiled.length}</span></div>
        <div class="section-body">${unfiled.map((n) => noteRow(n, q)).join('')}</div></section>`);
    }
    if (!blocks.length) {
      blocks.push(`<p class="empty-msg">${filtering ? 'No notes match your search or filters.' : (S.lastSync ? 'No lists yet.' : 'Loading your lists…')}</p>`);
    }
    $('lists-body').innerHTML = blocks.join('');
    $('total-label').textContent = total + (total === 1 ? ' note' : ' notes');
  }
  $('lists-body').addEventListener('click', (e) => {
    const sec = e.target.closest('[data-section]');
    if (sec) {
      const id = sec.dataset.section;
      F.collapsed.has(id) ? F.collapsed.delete(id) : F.collapsed.add(id);
      localStorage.setItem('notes-collapsed', JSON.stringify([...F.collapsed]));
      renderLists();
      return;
    }
    const act = e.target.closest('[data-act]');
    const row = e.target.closest('.note');
    if (!act || !row) return;
    const n = S.notes[row.dataset.id];
    if (!n) return;
    if (act.dataset.act === 'toggle') upsertLocal({ ...n, done: !n.done, updatedAt: nowIso() });
    if (act.dataset.act === 'edit') openEdit(n);
  });

  // ---------------------------------------------------------------- edit sheet
  let editing = null;
  function openEdit(n) {
    editing = n.id;
    $('edit-text').value = n.text;
    fillSelect($('edit-list'), listOptions(), n.listTypeId);
    fillSelect($('edit-pri'), prios().map((p) => ({ id: p.id, label: p.name })), n.priorityId);
    $('edit-meta').textContent = `Added by ${n.author || 'you'} · ${ago(n.createdAt)}`;
    $('edit-dialog').showModal();
  }
  $('edit-cancel').addEventListener('click', () => $('edit-dialog').close());
  $('edit-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = S.notes[editing];
    const text = $('edit-text').value.trim();
    if (n && text) upsertLocal({ ...n, text, listTypeId: $('edit-list').value || null, priorityId: $('edit-pri').value || null, updatedAt: nowIso() });
    $('edit-dialog').close();
  });
  $('edit-delete').addEventListener('click', () => {
    const n = S.notes[editing];
    if (n && confirm('Delete this note for everyone who can see it?')) {
      if (!n.version) { delete S.notes[n.id]; save(); renderAll(); } // never reached the server
      else upsertLocal({ ...n, deleted: true, updatedAt: nowIso() });
      $('edit-dialog').close();
    }
  });

  // ---------------------------------------------------------------- settings
  let users = null;
  async function loadUsers() {
    try { users = await api('GET', '/api/users'); } catch { users = null; }
    if (current() === 'settings') renderSettings();
  }
  function renderSettings() {
    const u = S.user;
    if (!u) return;
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    const listRows = [];
    const walk = (l, depth) => {
      listRows.push(`<div class="row${depth ? ' child' : ''}"><span class="grow">${esc(l.name)} <span class="tag ${l.joint ? 'shared' : 'personal'}">${l.joint ? 'Shared' : 'Personal'}</span></span>
        <button type="button" class="link" data-lt-rename="${esc(l.id)}">Rename</button>
        <button type="button" class="link danger" data-lt-delete="${esc(l.id)}">Delete</button></div>`);
      childrenOf(l.id).forEach((c) => walk(c, depth + 1));
    };
    roots().forEach((l) => walk(l, 0));
    const parentOpts = [{ id: '', label: 'None (a new section)' }, ...listOptions()];
    const priRows = prios().map((p) => `<div class="row"><span class="dot" style="width:10px;height:10px;border-radius:5px;background:${esc(priColors(p).dot)}"></span>
      <span class="grow">${esc(p.name)}</span>
      <button type="button" class="link" data-pri-rename="${esc(p.id)}">Rename</button>
      <button type="button" class="link danger" data-pri-delete="${esc(p.id)}">Delete</button></div>`).join('');

    $('settings-body').innerHTML = `
      <section class="card">
        <h2>${esc(u.displayName)}</h2>
        <p class="muted">Signed in as <strong>${esc(u.username)}</strong>${u.isAdmin ? ' (admin)' : ''}. ${S.lastSync ? 'Last synced ' + esc(ago(S.lastSync).toLowerCase()) + '.' : ''}</p>
        <div class="row"><span class="grow">Sync now</span><button type="button" class="link" id="sync-now">Sync</button></div>
        <div class="row"><span class="grow">Change password</span><button type="button" class="link" id="pw-open">Change</button></div>
        <form id="pw-form" class="inline-form" hidden>
          <div class="field"><label for="pw-cur">Current password</label><input id="pw-cur" type="password" autocomplete="current-password" required></div>
          <div class="field"><label for="pw-new">New password (8 or more characters)</label><input id="pw-new" type="password" autocomplete="new-password" minlength="8" required></div>
          <button type="submit" class="btn-primary">Save password</button>
        </form>
        <div class="row"><span class="grow">Sign out of this phone</span><button type="button" class="link danger" id="sign-out">Sign out</button></div>
      </section>

      <section class="card">
        <h2>Lists and sections</h2>
        <p class="muted">Shared lists are seen by everyone. Personal lists are only seen by you.</p>
        <div>${listRows.join('') || '<p class="muted">No lists yet.</p>'}</div>
        <form id="lt-form" class="inline-form">
          <div class="field"><label for="lt-name">New list or sub-section</label><input id="lt-name" placeholder="e.g. Groceries" required></div>
          <div class="field"><label for="lt-parent">Inside</label><div class="select-wrap"><select id="lt-parent">${parentOpts.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('')}</select></div></div>
          <label class="checkline"><input type="checkbox" id="lt-personal"> Personal (only me)</label>
          <button type="submit" class="btn-secondary">Add list</button>
        </form>
      </section>

      <section class="card">
        <h2>Priorities</h2>
        <div>${priRows || '<p class="muted">No priorities yet.</p>'}</div>
        <form id="pri-form" class="inline-form">
          <div class="two">
            <div class="field"><label for="pri-name">New priority</label><input id="pri-name" placeholder="e.g. Urgent" required></div>
            <div class="field"><label for="pri-color">Colour</label><input id="pri-color" type="color" value="#7c5cbf" style="padding:4px"></div>
          </div>
          <button type="submit" class="btn-secondary">Add priority</button>
        </form>
      </section>

      ${u.isAdmin ? `<section class="card">
        <h2>People</h2>
        <div>${users ? users.map((x) => `<div class="row"><span class="grow">${esc(x.displayName)} <span class="muted small">${esc(x.username)}${x.isAdmin ? ' · admin' : ''}</span></span></div>`).join('') : '<p class="muted">Connect to the server to see everyone.</p>'}</div>
        <form id="user-form" class="inline-form">
          <div class="two">
            <div class="field"><label for="nu-name">Name</label><input id="nu-name" autocomplete="off" required></div>
            <div class="field"><label for="nu-user">Username</label><input id="nu-user" autocapitalize="none" autocorrect="off" autocomplete="off" required></div>
          </div>
          <div class="field"><label for="nu-pass">Password (8 or more characters)</label><input id="nu-pass" type="text" autocomplete="off" minlength="8" required></div>
          <button type="submit" class="btn-secondary">Add person</button>
        </form>
      </section>` : ''}

      ${standalone ? '' : `<section class="card">
        <h2>Put Notes on your home screen</h2>
        <ol class="steps">
          <li><strong>iPhone:</strong> in Safari tap the Share button, then <strong>Add to Home Screen</strong>.</li>
          <li><strong>Android:</strong> in Chrome tap the ⋮ menu, then <strong>Add to Home screen</strong> or <strong>Install app</strong>.</li>
        </ol>
      </section>`}
    `;
    if (u.isAdmin && users === null) loadUsers();
  }

  async function settingsAction(fn, okMsg) {
    try { await fn(); await sync(); renderSettings(); if (okMsg) toast(okMsg); } catch (e) { toast(e.message); }
  }
  $('settings-body').addEventListener('click', (e) => {
    const t = e.target;
    if (t.id === 'sync-now') return sync().then(() => { renderSettings(); toast(syncState.status === 'idle' ? 'Up to date' : syncState.message); });
    if (t.id === 'sign-out') return signOut();
    if (t.id === 'pw-open') { $('pw-form').hidden = !$('pw-form').hidden; return; }
    if (t.dataset.ltRename) {
      const l = S.listTypes[t.dataset.ltRename];
      const name = prompt('New name', l.name);
      if (name && name.trim()) settingsAction(() => api('PATCH', '/api/list-types/' + l.id, { name: name.trim() }), 'Renamed');
    }
    if (t.dataset.ltDelete) {
      const l = S.listTypes[t.dataset.ltDelete];
      const n = visibleNotes().filter((x) => x.listTypeId === l.id).length;
      if (confirm(`Delete "${l.name}"?${n ? ` Its ${n} note(s) will move to Unfiled.` : ''}`)) {
        settingsAction(() => api('DELETE', '/api/list-types/' + l.id), 'Deleted');
      }
    }
    if (t.dataset.priRename) {
      const p = S.priorities[t.dataset.priRename];
      const name = prompt('New name', p.name);
      if (name && name.trim()) settingsAction(() => api('PATCH', '/api/priorities/' + p.id, { name: name.trim() }), 'Renamed');
    }
    if (t.dataset.priDelete) {
      const p = S.priorities[t.dataset.priDelete];
      if (confirm(`Delete the "${p.name}" priority?`)) settingsAction(() => api('DELETE', '/api/priorities/' + p.id), 'Deleted');
    }
  });
  $('settings-body').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.id === 'pw-form') {
      settingsAction(() => api('PUT', '/api/me/password', { currentPassword: $('pw-cur').value, newPassword: $('pw-new').value }), 'Password changed');
    }
    if (f.id === 'lt-form') {
      const parentId = $('lt-parent').value || null;
      const siblings = lists().filter((l) => (l.parentId || null) === parentId);
      const sortOrder = siblings.reduce((m, l) => Math.max(m, l.sortOrder || 0), 0) + 1;
      settingsAction(() => api('POST', '/api/list-types', { name: $('lt-name').value.trim(), parentId, personal: $('lt-personal').checked, sortOrder }), 'List added');
    }
    if (f.id === 'pri-form') {
      const rank = prios().reduce((m, p) => Math.max(m, p.rank || 0), 0) + 1;
      settingsAction(() => api('POST', '/api/priorities', { name: $('pri-name').value.trim(), color: $('pri-color').value, rank }), 'Priority added');
    }
    if (f.id === 'user-form') {
      settingsAction(async () => {
        await api('POST', '/api/users', { displayName: $('nu-name').value.trim(), username: $('nu-user').value.trim(), password: $('nu-pass').value });
        await loadUsers();
      }, 'Person added. Give them their username and password.');
    }
  });

  // ---------------------------------------------------------------- start
  window.addEventListener('hashchange', route);
  window.addEventListener('online', () => sync());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
  setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 30000);

  const hadController = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('Service worker not registered', e));
    // A new version of the app was installed: reload once, unless a note is half typed.
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded || !hadController) return;
      if ($('note-text').value.trim() || $('edit-dialog').open) return;
      reloaded = true;
      location.reload();
    });
  }

  route();
  sync();
})();
