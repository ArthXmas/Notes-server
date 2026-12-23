'use strict';
/*
 * Notes phone app. Served by the notes server itself and installed with "Add to Home Screen".
 * Everything is kept on the phone (localStorage) so notes can be captured offline,
 * then pushed and pulled through /api/sync whenever the server can be reached.
 */
(() => {
  // ---------------------------------------------------------------- storage
  const KEY = 'notes-app-v1';
  const TOKEN_KEY = KEY + '-session-token';
  const blank = () => ({
    token: null, user: null, cursor: 0,
    remember: true,       // "Keep me signed in": false keeps the token only until the app is closed
    tokenAt: null,        // when the token was issued, to renew it now and then
    notes: {},            // id -> note (server shape) + local flags: dirty, error
    listTypes: {},        // id -> list type
    priorities: {},       // id -> priority
    lastList: null, lastPri: null,
    lastSync: null,
  });
  let S = load();
  function load() {
    let s;
    try { s = Object.assign(blank(), JSON.parse(localStorage.getItem(KEY)) || {}); } catch { s = blank(); }
    if (!s.remember) { try { s.token = sessionStorage.getItem(TOKEN_KEY); } catch { s.token = null; } }
    return s;
  }
  function save() {
    try {
      // Without "Keep me signed in" the token lives in sessionStorage, which is cleared when the app is closed.
      if (S.remember) {
        sessionStorage.removeItem(TOKEN_KEY);
        localStorage.setItem(KEY, JSON.stringify(S));
      } else {
        if (S.token) sessionStorage.setItem(TOKEN_KEY, S.token); else sessionStorage.removeItem(TOKEN_KEY);
        localStorage.setItem(KEY, JSON.stringify({ ...S, token: null }));
      }
    } catch (e) { console.warn('Could not save', e); }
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

  // ---- due dates
  const pad = (n) => String(n).padStart(2, '0');
  const timeStr = (d) => `${d.getHours()}:${pad(d.getMinutes())}`;
  const toLocalInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayStart = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
  const daysBetween = (a, b) => Math.round((dayStart(b) - dayStart(a)) / 86400000);
  function at(daysAhead, hour) {
    const d = new Date();
    d.setDate(d.getDate() + daysAhead);
    d.setHours(hour, 0, 0, 0);
    return d;
  }
  // The choices in the Due dropdown, worked out fresh each time.
  function dueChoices() {
    const now = new Date();
    let today = at(0, 18);
    if (today <= now) { today = new Date(now.getTime() + 3600000); today.setSeconds(0, 0); }
    const day = now.getDay();
    const sat = (6 - day + 7) % 7 || 7;
    const mon = (1 - day + 7) % 7 || 7;
    const long = (d) => d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
    const out = [
      { id: '', label: 'No due date' },
      { id: 'today', label: `Today, ${timeStr(today)}`, at: today },
      { id: 'tomorrow', label: 'Tomorrow, 9:00', at: at(1, 9) },
    ];
    if (sat > 1) out.push({ id: 'sat', label: `${long(at(sat, 9))}, 9:00`, at: at(sat, 9) });
    if (mon > 1) out.push({ id: 'mon', label: `${long(at(mon, 9))}, 9:00`, at: at(mon, 9) });
    out.push({ id: 'pick', label: 'Pick a date and time…' });
    return out;
  }
  // Short label for a note's due time, e.g. "Today 18:00", "Sat 9:00", "22 Dec".
  function dueLabel(iso) {
    const d = new Date(iso);
    const days = daysBetween(new Date(), d);
    if (days === 0) return 'Today ' + timeStr(d);
    if (days === 1) return 'Tomorrow ' + timeStr(d);
    if (days === -1) return 'Yesterday';
    if (days > 1 && days < 7) return d.toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + timeStr(d);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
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
  const inBin = (n) => !!(n.listTypeId && S.listTypes[n.listTypeId] && S.listTypes[n.listTypeId].deleted);
  const visibleNotes = () => Object.values(S.notes).filter((n) => !n.deleted && !inBin(n));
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
  // The skins draw the chosen value themselves, over the real (see-through) dropdown.
  function showChosen() {
    const id = $('list-sel').value;
    const l = S.listTypes[id];
    const [parent, leaf] = l ? [listLabel(id).slice(0, -l.name.length), l.name] : ['', 'No lists yet'];
    $('list-sel-text').innerHTML = `<span class="sel-parent">${esc(parent)}</span>${esc(leaf)}`;
    const pri = S.priorities[$('pri-sel').value];
    $('pri-sel-text').textContent = pri ? pri.name : 'None';
    const due = chosenDue();
    $('due-sel-text').textContent = due ? dueLabel(due) : ($('due-sel').value ? 'Pick a date' : 'No date');
    const tone = l ? toneOf(rootOf(id).id) : null;
    setTone($('screen-home'), tone);
    if (current() === 'home') Skins.paintBar('home', tone);
  }
  // Each top-level list has a number, which the Colour skin turns into a colour.
  function toneOf(rootId) {
    const i = roots().findIndex((l) => l.id === rootId);
    return i < 0 ? null : i % 5;
  }
  function setTone(el, tone) {
    if (tone == null) delete el.dataset.tone; else el.dataset.tone = tone;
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
              id: n.id, text: n.text, listTypeId: n.listTypeId, priorityId: n.priorityId, done: n.done, deleted: n.deleted, dueAt: n.dueAt || null,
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
        // Deleted lists are kept (hidden) so their notes can come back if the list is restored.
        for (const [id, p] of Object.entries(S.priorities)) if (p.deleted) delete S.priorities[id];
        S.cursor = d.cursor;
        S.lastSync = nowIso();
        renewToken();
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
    if (r !== 'home') Skins.paintBar(r);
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
    const remember = $('auth-remember').checked;
    const body = { username: $('auth-user').value.trim(), password: $('auth-pass').value, remember };
    if (authMode === 'setup') body.displayName = $('auth-display').value.trim() || body.username;
    $('auth-submit').disabled = true;
    try {
      const r = await api('POST', authMode === 'setup' ? '/api/auth/register' : '/api/auth/login', body);
      const keepLast = S.user && S.user.id === r.user.id;
      if (!keepLast) S = blank();
      S.token = r.token; S.user = r.user;
      S.remember = remember; S.tokenAt = nowIso();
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
  // Keep me signed in: swap the token for a fresh one about once a day while the app is in use.
  let renewing = false;
  async function renewToken() {
    if (!S.remember || !S.token || renewing) return;
    if (S.tokenAt && Date.now() - Date.parse(S.tokenAt) < 86400000) return;
    renewing = true;
    try {
      const r = await api('POST', '/api/auth/refresh');
      if (r && r.token) { S.token = r.token; S.tokenAt = nowIso(); save(); }
    } catch { /* try again after the next sync */ } finally { renewing = false; }
  }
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
    el.classList.toggle('quiet', !pending && (syncState.status === 'idle' || syncState.status === 'syncing')); // nothing to tell: skins hide it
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
    showChosen();
  }
  function renderDueSelect() {
    const keep = $('due-sel').value;
    fillSelect($('due-sel'), dueChoices(), keep);
    $('due-pick-field').hidden = $('due-sel').value !== 'pick';
    showChosen();
  }
  function renderHome() {
    renderSync();
    renderHomeSelects();
    renderDueSelect();
    updateSaveBtn();
  }
  $('due-sel').addEventListener('change', () => {
    const pick = $('due-sel').value === 'pick';
    $('due-pick-field').hidden = !pick;
    if (pick && !$('due-pick').value) $('due-pick').value = toLocalInput(at(1, 9));
    showChosen();
  });
  $('due-pick').addEventListener('input', showChosen);
  function chosenDue() {
    const v = $('due-sel').value;
    if (!v) return null;
    if (v === 'pick') return $('due-pick').value ? new Date($('due-pick').value).toISOString() : null;
    const c = dueChoices().find((x) => x.id === v);
    return c && c.at ? c.at.toISOString() : null;
  }
  function updateSaveBtn() { $('save-btn').disabled = !$('note-text').value.trim(); }
  $('note-text').addEventListener('input', updateSaveBtn);
  $('list-sel').addEventListener('change', () => { S.lastList = $('list-sel').value; save(); showChosen(); });
  $('pri-sel').addEventListener('change', () => { S.lastPri = $('pri-sel').value; save(); showChosen(); });
  $('capture').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('note-text').value.trim();
    if (!text) return;
    const t = nowIso();
    const listTypeId = $('list-sel').value || null;
    const priorityId = $('pri-sel').value || null;
    const dueAt = chosenDue();
    S.lastList = listTypeId; S.lastPri = priorityId;
    const id = uuid();
    const synced = upsertLocal({
      id, userId: S.user.id, author: S.user.displayName, text, listTypeId, priorityId, dueAt,
      done: false, deleted: false, createdAt: t, updatedAt: t, version: 0,
    });
    $('note-text').value = '';
    $('due-sel').value = '';
    $('due-pick').value = '';
    $('due-pick-field').hidden = true;
    updateSaveBtn();
    showChosen();
    if (listTypeId) { F.tab = F.only = rootOf(listTypeId).id; }
    toast('Saved to ' + listLabel(listTypeId) + (dueAt ? ' · due ' + dueLabel(dueAt) : ''));
    synced.then(() => {
      if (S.notes[id] && S.notes[id].dirty) toast('Saved on this phone. It will sync when the server can be reached.');
    });
  });

  // ---------------------------------------------------------------- lists page
  const F = { q: '', owner: 'all', pri: new Set(), showDone: false, due: false, collapsed: new Set(JSON.parse(localStorage.getItem('notes-collapsed') || '[]')) };
  // For skins that show one list at a time (tab) or one open list (only). undefined = the first list.
  F.tab = undefined; F.only = undefined;
  $('search').addEventListener('input', () => { F.q = $('search').value; renderLists(); });

  function renderChips() {
    const chip = (attrs, pressed, inner) => `<button type="button" class="chip" ${attrs} aria-pressed="${pressed}">${inner}</button>`;
    let h = [['all', 'All'], ['shared', 'Shared'], ['personal', 'Personal']]
      .map(([id, lab]) => chip(`data-owner="${id}"`, F.owner === id, lab)).join('');
    h += '<span class="chip-sep" aria-hidden="true"></span>';
    h += prios().map((p) => chip(`data-pri="${esc(p.id)}"`, F.pri.has(p.id), `<span class="dot" style="background:${esc(priColors(p).dot)}"></span>${esc(p.name)}`)).join('');
    h += chip('data-due="1"', F.due, 'Has due date');
    h += chip('data-done="1"', F.showDone, 'Show done');
    $('chips').innerHTML = h;
  }
  $('chips').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.owner) F.owner = b.dataset.owner;
    if (b.dataset.pri) F.pri.has(b.dataset.pri) ? F.pri.delete(b.dataset.pri) : F.pri.add(b.dataset.pri);
    if (b.dataset.done) F.showDone = !F.showDone;
    if (b.dataset.due) F.due = !F.due;
    renderLists();
  });
  // The same filters as one dropdown, for skins that show "Show everything" instead of the chips.
  function renderShow() {
    const pri = prios().filter((p) => F.pri.has(p.id));
    const opts = [['all', 'Everything'], ['shared', 'Shared lists'], ['personal', 'Personal lists'],
      ...prios().map((p) => ['pri:' + p.id, p.name + ' priority']), ['due', 'Notes with a due date'], ['done', 'Everything, with done notes']];
    const value = pri.length ? 'pri:' + pri[0].id : F.due ? 'due' : F.owner !== 'all' ? F.owner : F.showDone ? 'done' : 'all';
    fillSelect($('show-sel'), opts.map(([id, label]) => ({ id, label })), value);
    const label = opts.find((o) => o[0] === value)[1];
    $('show-sel-text').textContent = label[0].toLowerCase() + label.slice(1);
  }
  function clearFilters() { F.owner = 'all'; F.pri.clear(); F.due = false; F.showDone = false; }
  $('show-sel').addEventListener('change', () => {
    const v = $('show-sel').value;
    clearFilters();
    if (v === 'shared' || v === 'personal') F.owner = v;
    if (v === 'due') F.due = true;
    if (v === 'done') F.showDone = true;
    if (v.startsWith('pri:')) F.pri.add(v.slice(4));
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
    const ps = prios();
    const status = n.error ? `<span class="failed"><span class="sep"> · </span>Not saved: ${esc(n.error)}</span>` : (n.dirty ? '<span class="pending"><span class="sep"> · </span>Waiting to sync</span>' : '');
    // For the skins: the first priority is the most urgent, the middle one is the default.
    const cls = [n.done && 'done', status && 'has-status', n.dueAt && 'has-due',
      p && ps.length > 1 && p.id === ps[0].id && 'pri-top', p && p.id === ps[Math.floor(ps.length / 2)].id && 'pri-mid'].filter(Boolean);
    return `<div class="${['note', ...cls].join(' ')}" data-id="${esc(n.id)}">
      <button type="button" class="check" data-act="toggle" aria-label="${n.done ? 'Mark not done' : 'Mark done'}: ${esc(n.text.slice(0, 60))}">
        <span class="box"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg></span>
      </button>
      <button type="button" class="note-main" data-act="edit" aria-label="Edit note">
        <span class="note-text">${highlight(n.text, q)}</span>
        <span class="note-meta"><span class="by">${esc(n.author || '')}${n.author ? ' · ' : ''}${esc(ago(n.createdAt))}</span>${status}</span>
      </button>
      <span class="note-tags">
        ${p ? `<span class="pri" style="background:${esc(c.bg)};color:${esc(c.fg)}">${esc(p.name)}</span>` : ''}
        ${n.dueAt ? `<span class="due${!n.done && Date.parse(n.dueAt) < Date.now() ? ' overdue' : ''}">${esc(dueLabel(n.dueAt))}</span>` : ''}
      </span>
    </div>`;
  }
  function renderLists() {
    renderChips();
    renderShow();
    const layout = Skins.current.layout;
    const q = F.q.trim().toLowerCase();
    const filtering = !!q || F.pri.size > 0 || F.owner !== 'all' || F.due;
    const rank = (n) => (S.priorities[n.priorityId] ? S.priorities[n.priorityId].rank : 999);
    const match = (n) => (!q || n.text.toLowerCase().includes(q))
      && (F.pri.size === 0 || F.pri.has(n.priorityId))
      && (F.showDone || !n.done)
      && (!F.due || !!n.dueAt);
    const all = visibleNotes();
    const notesIn = (id) => all.filter((n) => n.listTypeId === id && match(n))
      .sort((a, b) => (a.done - b.done)
        || (F.due ? (a.dueAt || '').localeCompare(b.dueAt || '') : 0)
        || (rank(a) - rank(b)) || b.createdAt.localeCompare(a.createdAt));

    let total = 0;
    const blocks = [];
    const ids = roots().map((l) => l.id);
    if (layout === 'tabs' && !ids.includes(F.tab)) F.tab = ids[0];
    if (F.only === undefined) F.only = ids[0];
    const tabbed = layout === 'tabs' && !filtering; // one list at a time, unless searching or filtering
    if (layout === 'tabs') renderTabs(filtering ? null : F.tab);
    const ownerOk = (l) => F.owner === 'all' || (F.owner === 'shared') === !!l.joint;
    // A sub-section, and its own sub-sections flattened beneath it.
    const subBlocks = (parent, prefix) => childrenOf(parent.id).flatMap((c) => {
      const ns = notesIn(c.id);
      const label = prefix ? prefix + ' › ' + c.name : c.name;
      const me = { id: c.id, name: c.name, label, ns };
      return [me, ...subBlocks(c, label)];
    });
    for (const l of roots()) {
      if (!ownerOk(l)) continue;
      const own = notesIn(l.id);
      const subs = subBlocks(l, '').filter((s) => !filtering || s.ns.length);
      const count = own.length + subs.reduce((a, s) => a + s.ns.length, 0);
      if (filtering && !count) continue;
      total += count;
      if (tabbed && l.id !== F.tab) continue;
      const open = filtering || (layout === 'tabs' || (layout === 'accordion' ? F.only === l.id : !F.collapsed.has(l.id)));
      let body = '';
      if (open) {
        body += own.map((n) => noteRow(n, q)).join('');
        if (!own.length && !subs.length) body += '<p class="none">No notes yet</p>';
        for (const s of subs) {
          body += `<div class="sub"><div class="sub-head"><span>${esc(s.label)}</span><span>${s.ns.length}</span>${moreBtn(s.id, s.name)}</div>`;
          body += s.ns.length ? s.ns.map((n) => noteRow(n, q)).join('') : '<p class="none">No notes yet</p>';
          body += '</div>';
        }
      }
      blocks.push(`<section class="section" data-tone="${toneOf(l.id)}">
        <div class="section-headrow">
          <button type="button" class="section-head" data-section="${esc(l.id)}" aria-expanded="${open}">
            <span class="name">${esc(l.name)}</span>
            <span class="tag ${l.joint ? 'shared' : 'personal'}">${l.joint ? 'Shared' : 'Personal'}</span>
            <span class="count" data-notes="${count === 1 ? 'note' : 'notes'}">${count}</span>
            <svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
          </button>
          ${moreBtn(l.id, l.name)}
        </div>
        ${open ? `<div class="section-body">${body}</div>` : ''}
      </section>`);
    }
    // Notes with no list (or a list that was deleted) are only visible to their author.
    const unfiled = all.filter((n) => (!n.listTypeId || !S.listTypes[n.listTypeId]) && match(n));
    // (Notes in deleted lists are in Recently deleted, not here.)
    if (unfiled.length && F.owner !== 'shared') { // shown under every tab, as they have no list of their own
      total += unfiled.length;
      blocks.push(`<section class="section"><div class="section-head" style="cursor:default"><span class="name">Unfiled</span><span class="count">${unfiled.length}</span></div>
        <div class="section-body">${unfiled.map((n) => noteRow(n, q)).join('')}</div></section>`);
    }
    if (!blocks.length) {
      blocks.push(`<p class="empty-msg">${filtering ? 'No notes match your search or filters.' : (S.lastSync ? 'No lists yet. Add one below.' : 'Loading your lists…')}</p>`);
    }
    blocks.push(`<button type="button" class="btn-add-list" data-new-list="1">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
      New list</button>`);
    blocks.push(`<button type="button" class="btn-bin" data-bin="1">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
      Recently deleted</button>`);
    $('lists-body').innerHTML = blocks.join('');
    if (layout === 'columns') inColumns();
    $('total-label').textContent = total + (total === 1 ? ' note' : ' notes');
  }
  function moreBtn(id, name) {
    return `<button type="button" class="icon-btn more" data-manage="${esc(id)}" aria-label="Options for ${esc(name)}">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>`;
  }
  // Two columns of lists: each list goes under whichever column is shorter so far.
  function inColumns() {
    const sections = [...$('lists-body').querySelectorAll('.section')];
    if (!sections.length) return;
    const heights = sections.map((s) => s.offsetHeight);
    const wrap = document.createElement('div');
    wrap.className = 'cols';
    wrap.innerHTML = '<div class="col"></div><div class="col"></div>';
    const total = [0, 0];
    sections[0].before(wrap);
    sections.forEach((s, i) => {
      const c = total[0] <= total[1] ? 0 : 1;
      wrap.children[c].append(s);
      total[c] += heights[i];
    });
  }
  let shownTab;
  function renderTabs(on) {
    const nav = $('list-tabs');
    nav.innerHTML = roots().map((l) => `<button type="button" class="tab" data-tab="${esc(l.id)}" aria-pressed="${l.id === on}">${esc(l.name)}</button>`).join('')
      + `<button type="button" class="tab tab-add" data-new-list="1" aria-label="New list">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>`;
    // Bring a newly chosen tab into view, but leave the row alone otherwise.
    const tab = nav.querySelector('[aria-pressed="true"]');
    if (tab && on !== shownTab) nav.scrollLeft = tab.offsetLeft - (nav.clientWidth - tab.offsetWidth) / 2;
    shownTab = on;
  }
  $('list-tabs').addEventListener('click', (e) => {
    if (e.target.closest('[data-new-list]')) return openListForm({ mode: 'new' });
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    F.tab = b.dataset.tab;
    // A tab always shows its whole list, so it ends any search or filter.
    if (F.q || F.owner !== 'all' || F.pri.size || F.due) { clearFilters(); F.q = $('search').value = ''; }
    renderLists();
    window.scrollTo(0, 0);
  });
  $('lists-body').addEventListener('click', (e) => {
    const manage = e.target.closest('[data-manage]');
    if (manage) return openListMenu(manage.dataset.manage);
    if (e.target.closest('[data-new-list]')) return openListForm({ mode: 'new' });
    if (e.target.closest('[data-bin]')) return openBin();
    const sec = e.target.closest('[data-section]');
    if (sec) {
      const id = sec.dataset.section;
      if (Skins.current.layout === 'tabs') return; // the open list is chosen with the tabs
      if (Skins.current.layout === 'accordion') { F.only = F.only === id ? null : id; renderLists(); return; }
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

  // ---------------------------------------------------------------- add / rename / delete lists
  // These change the server straight away, so they need a connection.
  async function serverAction(fn, okMsg) {
    try { await fn(); await sync(); if (okMsg) toast(okMsg); return true; } catch (e) { toast(e.message); return false; }
  }
  let menuList = null;
  function openListMenu(id) {
    const l = S.listTypes[id];
    if (!l) return;
    menuList = id;
    $('list-menu-title').textContent = listLabel(id);
    $('list-menu-dialog').showModal();
  }
  $('list-menu-dialog').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const l = S.listTypes[menuList];
    $('list-menu-dialog').close();
    if (!l || b.dataset.menu === 'cancel') return;
    if (b.dataset.menu === 'sub') openListForm({ mode: 'new', parentId: l.id });
    if (b.dataset.menu === 'rename') openListForm({ mode: 'rename', id: l.id });
    if (b.dataset.menu === 'delete') deleteList(l);
  });
  function deleteList(l) {
    const ids = new Set([l.id]);
    for (let grew = true; grew;) { grew = false; for (const x of lists()) if (x.parentId && ids.has(x.parentId) && !ids.has(x.id)) { ids.add(x.id); grew = true; } }
    const n = visibleNotes().filter((x) => ids.has(x.listTypeId)).length;
    const subs = ids.size - 1;
    const what = [subs ? `${subs} sub-section${subs === 1 ? '' : 's'}` : '', n ? `${n} note${n === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
    if (!confirm(`Delete "${l.name}"${what ? ` with its ${what}` : ''}${l.joint ? ' for everyone' : ''}?\n\nYou can restore it from Recently deleted for 30 days.`)) return;
    serverAction(() => api('DELETE', '/api/list-types/' + l.id), `Deleted "${l.name}". Restore it from Recently deleted.`);
  }

  // ---- Recently deleted (lists kept for 30 days)
  async function openBin() {
    $('bin-list').innerHTML = '<p class="muted">Loading…</p>';
    $('bin-dialog').showModal();
    let items;
    try { items = await api('GET', '/api/list-types/deleted'); } catch (e) {
      $('bin-list').innerHTML = `<p class="muted">${esc(e.message)}</p>`;
      return;
    }
    // Show each deletion once: sub-sections deleted together with their list come back with it.
    const byId = new Map(items.map((x) => [x.id, x]));
    const top = items.filter((x) => !(x.parentId && byId.has(x.parentId) && byId.get(x.parentId).deletedAt === x.deletedAt));
    const subsOf = (x) => items.filter((y) => y !== x && y.deletedAt === x.deletedAt && isUnder(y, x, byId));
    $('bin-list').innerHTML = top.length ? top.map((x) => {
      const subs = subsOf(x);
      const notes = x.noteCount + subs.reduce((a, y) => a + y.noteCount, 0);
      const days = Math.max(0, Math.ceil((Date.parse(x.purgeAt) - Date.now()) / 86400000));
      const parent = x.parentId && S.listTypes[x.parentId] ? listLabel(x.parentId) + ' › ' : '';
      return `<div class="row bin-row"><span class="grow"><strong>${esc(parent + x.name)}</strong>
        <span class="muted small" style="display:block">Deleted ${esc(ago(x.deletedAt).toLowerCase())} · ${notes} note${notes === 1 ? '' : 's'}${subs.length ? ` · ${subs.length} sub-section${subs.length === 1 ? '' : 's'}` : ''} · ${days} day${days === 1 ? '' : 's'} left</span></span>
        <button type="button" class="link" data-restore="${esc(x.id)}">Restore</button></div>`;
    }).join('') : '<p class="muted">Nothing here. Deleted lists stay here for 30 days.</p>';
  }
  function isUnder(y, x, byId) {
    for (let p = byId.get(y.parentId), i = 0; p && i < 50; p = byId.get(p.parentId), i++) if (p.id === x.id) return true;
    return false;
  }
  $('bin-dialog').addEventListener('click', async (e) => {
    if (e.target.closest('#bin-close')) return $('bin-dialog').close();
    const b = e.target.closest('[data-restore]');
    if (!b) return;
    b.disabled = true;
    const ok = await serverAction(() => api('POST', `/api/list-types/${b.dataset.restore}/restore`), 'Restored');
    if (ok) { renderLists(); openBin(); } else b.disabled = false;
  });

  let listForm = null;
  function openListForm(opts) {
    listForm = opts;
    const renaming = opts.mode === 'rename';
    const l = renaming ? S.listTypes[opts.id] : null;
    $('list-form-title').textContent = renaming ? 'Rename list' : (opts.parentId ? `New sub-section in ${listLabel(opts.parentId)}` : 'New list');
    $('list-name').value = renaming ? l.name : '';
    $('list-inside-field').hidden = renaming;
    fillSelect($('list-inside'), [{ id: '', label: 'Nothing (a new list)' }, ...listOptions()], opts.parentId || '');
    updatePersonalField();
    $('list-personal').checked = false;
    $('list-form-save').textContent = renaming ? 'Save' : 'Add';
    $('list-form-dialog').showModal();
    $('list-name').focus();
  }
  // Sub-sections take their parent's sharing, so only a new top-level list asks.
  function updatePersonalField() {
    $('list-personal-field').hidden = listForm.mode === 'rename' || !!$('list-inside').value;
  }
  $('list-inside').addEventListener('change', updatePersonalField);
  $('list-form-cancel').addEventListener('click', () => $('list-form-dialog').close());
  $('list-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('list-name').value.trim();
    if (!name) return;
    $('list-form-save').disabled = true;
    let ok;
    if (listForm.mode === 'rename') {
      ok = await serverAction(() => api('PATCH', '/api/list-types/' + listForm.id, { name }), 'Renamed');
    } else {
      const parentId = $('list-inside').value || null;
      const siblings = lists().filter((l) => (l.parentId || null) === parentId);
      const sortOrder = siblings.reduce((m, l) => Math.max(m, l.sortOrder || 0), 0) + 1;
      ok = await serverAction(() => api('POST', '/api/list-types', { name, parentId, sortOrder, personal: !parentId && $('list-personal').checked }),
        `Added "${name}"`);
      if (ok && parentId) { F.collapsed.delete(rootOf(parentId).id); }
      if (ok) {
        const added = lists().find((l) => l.name === name && (l.parentId || null) === parentId);
        if (added) F.tab = F.only = rootOf(added.id).id; // show the list it went in
      }
    }
    $('list-form-save').disabled = false;
    if (ok) { $('list-form-dialog').close(); renderLists(); }
  });
  function rootOf(id) {
    let l = S.listTypes[id];
    for (let i = 0; l && l.parentId && S.listTypes[l.parentId] && i < 20; i++) l = S.listTypes[l.parentId];
    return l || { id };
  }

  // ---------------------------------------------------------------- edit sheet
  let editing = null;
  function openEdit(n) {
    editing = n.id;
    setTone($('edit-dialog'), n.listTypeId && S.listTypes[n.listTypeId] ? toneOf(rootOf(n.listTypeId).id) : null);
    $('edit-text').value = n.text;
    fillSelect($('edit-list'), listOptions(), n.listTypeId);
    fillSelect($('edit-pri'), prios().map((p) => ({ id: p.id, label: p.name })), n.priorityId);
    $('edit-due').value = n.dueAt ? toLocalInput(new Date(n.dueAt)) : '';
    $('edit-meta').textContent = `Added by ${n.author || 'you'} · ${ago(n.createdAt)}`;
    $('edit-dialog').showModal();
  }
  $('edit-cancel').addEventListener('click', () => $('edit-dialog').close());
  $('edit-due-clear').addEventListener('click', () => { $('edit-due').value = ''; });
  $('edit-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = S.notes[editing];
    const text = $('edit-text').value.trim();
    const dueAt = $('edit-due').value ? new Date($('edit-due').value).toISOString() : null;
    if (n && text) upsertLocal({ ...n, text, listTypeId: $('edit-list').value || null, priorityId: $('edit-pri').value || null, dueAt, updatedAt: nowIso() });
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
    const priRows = prios().map((p) => `<div class="row"><span class="dot" style="width:10px;height:10px;border-radius:5px;background:${esc(priColors(p).dot)}"></span>
      <span class="grow">${esc(p.name)}</span>
      <button type="button" class="link" data-pri-rename="${esc(p.id)}">Rename</button>
      <button type="button" class="link danger" data-pri-delete="${esc(p.id)}">Delete</button></div>`).join('');

    $('settings-body').innerHTML = `
      <section class="card">
        <h2 id="skin-title">Skin</h2>
        <div class="skins" role="radiogroup" aria-labelledby="skin-title">${Skins.all.map(skinChoice).join('')}</div>
        <p class="muted small">Changes the look on this phone only.</p>
      </section>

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
        <h2>Reminders</h2>
        <p class="muted">Get a notification on this phone when a note is due. Shared notes remind everyone; personal notes remind only you.</p>
        <div id="push-area"><p class="muted">Checking…</p></div>
      </section>

      <section class="card">
        <h2>Lists</h2>
        <p class="muted">Add, rename and delete lists on the Lists page. Use <strong>New list</strong> at the bottom, or the <strong>⋯</strong> button on any list.</p>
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

      ${u.isAdmin ? `<section class="card">
        <h2>Server</h2>
        <div id="server-info"><p class="muted">Checking…</p></div>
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
    renderPush();
    if (u.isAdmin) renderServerInfo();
  }

  // ---- skins (see skins.js)
  function skinChoice(k) {
    const [bg, ink, field, button] = k.mini;
    return `<label class="skin"><input type="radio" name="skin" value="${k.id}"${k === Skins.current ? ' checked' : ''}>
      <span class="skin-pic"><span class="skin-mini${k.square ? ' square' : ''}" style="background:${bg}">${[ink, ink, field, button].map((c) => `<i style="background:${c}"></i>`).join('')}</span></span>
      <span class="skin-name">${k.name}</span></label>`;
  }
  function chooseSkin(id) {
    Skins.choose(id);
    clearFilters(); // skins show the filters in different ways, so start clean
    Skins.paintBar('settings');
  }

  // ---- server version and updates (admin)
  const RELEASE_URL = 'https://github.com/ArthXmas/Notes-server/releases/latest';
  async function renderServerInfo() {
    const el = $('server-info');
    if (!el) return;
    let info;
    try { info = await api('GET', '/api/admin/server'); } catch (e) { el.innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
    const built = info.builtAt ? `built ${new Date(info.builtAt).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : 'local build';
    el.innerHTML = `
      <p>Version ${esc(info.version)}, ${esc(built)}${info.commit ? ` (${esc(info.commit)})` : ''}. Running from the ${info.runningFrom === 'zip' ? 'update zip' : 'server image'}.</p>
      <p class="muted">Your lists and notes are kept through every update, and the database is backed up first${info.backups.length ? ` (${info.backups.length} backup${info.backups.length === 1 ? '' : 's'} so far)` : ''}.</p>
      ${info.updatesAllowed ? `
      <ol class="steps">
        <li>Download <strong>notes-server.zip</strong> from the <a href="${RELEASE_URL}" target="_blank" rel="noopener">latest release</a>.</li>
        <li>Choose it below. The server backs up, updates and restarts (about 20 seconds).</li>
      </ol>
      <label class="btn-secondary file-btn" for="update-file">Upload update zip</label>
      <input type="file" id="update-file" accept=".zip,application/zip" class="visually-hidden">
      <p class="muted small">Or copy the zip into the app's data folder on the server and restart the app.</p>`
    : '<p class="muted">Updating from the app is turned off on this server. Copy the zip into the data folder and restart the app instead.</p>'}`;
  }
  async function uploadUpdate(file) {
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) { toast('Choose the notes-server.zip file'); return; }
    toast('Uploading update…');
    try {
      const res = await fetch('/api/admin/update', { method: 'POST', headers: { authorization: 'Bearer ' + S.token, 'content-type': 'application/zip' }, body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Server error (${res.status})`);
    } catch (e) { toast("Update wasn't installed: " + e.message); return; }
    $('server-info').innerHTML = '<p><strong>Updating…</strong> The server is restarting. This page reloads when it\'s back.</p>';
    const started = Date.now();
    await new Promise((r) => setTimeout(r, 3000));
    while (Date.now() - started < 120000) {
      try {
        const r = await fetch('/api/health', { cache: 'no-store' });
        if (r.ok) { location.reload(); return; }
      } catch { /* still restarting */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    $('server-info').innerHTML = '<p>The server hasn\'t come back after 2 minutes. Check the app in TrueNAS (Apps > notes-server).</p>';
  }
  $('settings-body').addEventListener('change', (e) => {
    if (e.target.id === 'update-file') uploadUpdate(e.target.files[0]);
    if (e.target.name === 'skin') chooseSkin(e.target.value);
  });

  // ---------------------------------------------------------------- push notifications
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let vapidKey = null;
  function b64ToBytes(b64) {
    const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  }
  async function currentSub() {
    const reg = await navigator.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  }
  async function renderPush() {
    const el = $('push-area');
    if (!el) return;
    if (!pushSupported()) {
      el.innerHTML = isIOS && !isStandalone()
        ? '<p>On iPhone, reminders only work from the Home Screen app. Add Notes to your Home Screen (Share, then Add to Home Screen), open it from there, and come back here.</p>'
        : '<p>This browser can\'t show notifications. On iPhone use the Home Screen app; on Android use Chrome.</p>';
      return;
    }
    if (Notification.permission === 'denied') {
      el.innerHTML = '<p>Notifications are blocked for Notes. Turn them on in the phone\'s Settings (Notifications, then Notes), then come back here.</p>';
      return;
    }
    let sub = null;
    try { sub = await currentSub(); } catch { /* no service worker yet */ }
    if (!vapidKey) { try { vapidKey = (await api('GET', '/api/push/key')).publicKey; } catch { /* offline */ } }
    el.innerHTML = sub
      ? `<div class="row"><span class="grow">Reminders are <strong>on</strong> for this phone</span><button type="button" class="link" id="push-test">Send a test</button></div>
         <div class="row"><span class="grow">Stop reminders on this phone</span><button type="button" class="link danger" id="push-off">Turn off</button></div>`
      : `<button type="button" class="btn-primary" id="push-on"${vapidKey ? '' : ' disabled'}>Turn on reminders</button>
         ${vapidKey ? '' : '<p class="muted small">Connect to the server to turn reminders on.</p>'}`;
  }
  async function enablePush() {
    // Ask straight away: iPhones only allow the question right after a tap.
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { renderPush(); return; }
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapidKey) });
      await api('POST', '/api/push/subscribe', sub.toJSON());
      toast('Reminders are on for this phone');
    } catch (e) {
      toast("Couldn't turn on reminders: " + e.message);
    }
    renderPush();
  }
  async function disablePush() {
    try {
      const sub = await currentSub();
      if (sub) {
        await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
        await sub.unsubscribe();
      }
      toast('Reminders are off for this phone');
    } catch (e) { toast(e.message); }
    renderPush();
  }
  // Re-register this phone's subscription with the server now and then (cheap, and repairs a reset server).
  async function refreshPushSub() {
    if (!S.token || !pushSupported() || Notification.permission !== 'granted') return;
    try {
      const sub = await currentSub();
      if (sub) await api('POST', '/api/push/subscribe', sub.toJSON());
    } catch { /* offline: try next time */ }
  }

  async function settingsAction(fn, okMsg) {
    try { await fn(); await sync(); renderSettings(); if (okMsg) toast(okMsg); } catch (e) { toast(e.message); }
  }
  $('settings-body').addEventListener('click', (e) => {
    const t = e.target;
    if (t.id === 'sync-now') return sync().then(() => { renderSettings(); toast(syncState.status === 'idle' ? 'Up to date' : syncState.message); });
    if (t.id === 'sign-out') return signOut();
    if (t.id === 'push-on') return enablePush();
    if (t.id === 'push-off') return disablePush();
    if (t.id === 'push-test') {
      return api('POST', '/api/push/test').then((r) => toast(
        r.sent ? 'Test sent. It should arrive in a few seconds.'
          : r.failed ? "The server couldn't reach the notification service. Check the server has internet access."
            : 'No phone to send to. Try turning reminders off and on.'), (e) => toast(e.message));
    }
    if (t.id === 'pw-open') { $('pw-form').hidden = !$('pw-form').hidden; return; }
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
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (current() === 'home') renderDueSelect(); // keep "Today, 18:00" etc. current
    sync();
  });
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
  sync().then(refreshPushSub);
})();
