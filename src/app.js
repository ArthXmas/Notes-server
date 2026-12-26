'use strict';

const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const webpush = require('web-push');
const fs = require('fs');
const path = require('path');
const { open } = require('./db');
const { listBackups } = require('./backups');
const { readUpdateZip } = require('./update-zip');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const TOKEN_LIFETIME = process.env.TOKEN_LIFETIME || '180d'; // "Keep me signed in": long, so phones stay signed in offline, and renewed while used
const SHORT_TOKEN_LIFETIME = process.env.SHORT_TOKEN_LIFETIME || '12h'; // when "Keep me signed in" is off
const MAX_NOTE_LENGTH = 20000;
const MAX_SYNC_BATCH = 500;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isUuid = (v) =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const isIsoDate = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const bool = (v) => (v ? 1 : 0);

function createApp({
  dataDir = process.env.DATA_DIR || './data',
  jwtSecret = process.env.JWT_SECRET,
  allowRegistration = process.env.ALLOW_REGISTRATION === 'true',
  pushSend = null, // tests pass a fake; normally web-push sends through Apple / Google push services
  // The app's folder on the server, where update zips go. Uploads are only possible when this copy of
  // the app was unpacked from a zip into <folder>/app (the HexOS install), since only then does a
  // restart pick the new zip up.
  appFolder = process.env.APP_FOLDER || null,
  zipInstall = !!appFolder && path.resolve(__dirname, '..') === path.resolve(appFolder, 'app'),
  onUpdateSaved = () => {}, // the server exits here; Docker restarts it and the YAML unpacks the new zip
} = {}) {
  const store = open(dataDir);
  const { db, nextVersion, currentVersion, getMeta, setMeta } = store;

  // Use the configured secret, or generate one once and keep it in the database.
  if (!jwtSecret) {
    const row = getMeta.get('jwt_secret');
    jwtSecret = row ? row.value : crypto.randomBytes(48).toString('hex');
    if (!row) setMeta.run('jwt_secret', jwtSecret);
  }

  // ---------- serializers (DB snake_case -> API camelCase) ----------
  const userOut = (u) => ({ id: u.id, username: u.username, displayName: u.display_name, isAdmin: !!u.is_admin, createdAt: u.created_at });
  const listTypeOut = (r) => ({ id: r.id, name: r.name, parentId: r.parent_id, joint: r.owner_id == null, ownerId: r.owner_id, sortOrder: r.sort_order, version: r.version, updatedAt: r.updated_at, deleted: !!r.deleted, deletedAt: r.deleted_at || null });
  const priorityOut = (r) => ({ id: r.id, name: r.name, rank: r.rank, color: r.color, version: r.version, updatedAt: r.updated_at, deleted: !!r.deleted });
  const noteOut = (r) => ({
    id: r.id, userId: r.user_id, author: r.author ?? undefined, text: r.text, listTypeId: r.list_type_id, priorityId: r.priority_id,
    done: !!r.done, dueAt: r.due_at || null, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version, deleted: !!r.deleted,
  });

  // SQL for "user @me can see note n" (needs: LEFT JOIN list_types lt ON lt.id = n.list_type_id)
  const VISIBLE = '(n.user_id = @me OR (n.list_type_id IS NOT NULL AND lt.owner_id IS NULL))';

  // ---------- prepared statements ----------
  const q = {
    userCount: db.prepare('SELECT COUNT(*) AS n FROM users'),
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    allUsers: db.prepare('SELECT * FROM users ORDER BY created_at'),
    insertUser: db.prepare('INSERT INTO users(id, username, display_name, password_hash, is_admin, created_at) VALUES(?,?,?,?,?,?)'),
    setPassword: db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),

    listTypes: db.prepare('SELECT * FROM list_types WHERE deleted = 0 AND (owner_id IS NULL OR owner_id = ?) ORDER BY sort_order, name'),
    listTypeById: db.prepare('SELECT * FROM list_types WHERE id = ?'),
    insertListType: db.prepare('INSERT INTO list_types(id, name, parent_id, owner_id, sort_order, version, updated_at) VALUES(?,?,?,?,?,?,?)'),
    updateListType: db.prepare('UPDATE list_types SET name = ?, parent_id = ?, sort_order = ?, version = ?, updated_at = ? WHERE id = ?'),
    deleteListType: db.prepare('UPDATE list_types SET deleted = 1, deleted_at = ?, version = ?, updated_at = ? WHERE id = ?'),
    restoreListType: db.prepare('UPDATE list_types SET deleted = 0, deleted_at = NULL, version = ?, updated_at = ? WHERE id = ?'),
    allChildren: db.prepare('SELECT * FROM list_types WHERE parent_id = ?'),
    deletedListTypes: db.prepare(`SELECT lt.*, (SELECT COUNT(*) FROM notes n WHERE n.list_type_id = lt.id AND n.deleted = 0) AS note_count
                                  FROM list_types lt WHERE lt.deleted = 1 AND lt.deleted_at >= ? AND (lt.owner_id IS NULL OR lt.owner_id = ?)
                                  ORDER BY lt.deleted_at DESC, lt.name`),
    listTypeChildren: db.prepare('SELECT id FROM list_types WHERE parent_id = ? AND deleted = 0'),
    listTypesSince: db.prepare('SELECT * FROM list_types WHERE version > ? AND (owner_id IS NULL OR owner_id = ?) ORDER BY version'),

    priorities: db.prepare('SELECT * FROM priorities WHERE deleted = 0 ORDER BY rank, name'),
    priorityById: db.prepare('SELECT * FROM priorities WHERE id = ?'),
    insertPriority: db.prepare('INSERT INTO priorities(id, name, rank, color, version, updated_at) VALUES(?,?,?,?,?,?)'),
    updatePriority: db.prepare('UPDATE priorities SET name = ?, rank = ?, color = ?, version = ?, updated_at = ? WHERE id = ?'),
    deletePriority: db.prepare('UPDATE priorities SET deleted = 1, version = ?, updated_at = ? WHERE id = ?'),
    prioritiesSince: db.prepare('SELECT * FROM priorities WHERE version > ? ORDER BY version'),

    noteById: db.prepare('SELECT * FROM notes WHERE id = ?'),
    insertNote: db.prepare(`INSERT INTO notes(id, user_id, text, list_type_id, priority_id, done, due_at, created_at, updated_at, version, deleted)
                            VALUES(@id, @user_id, @text, @list_type_id, @priority_id, @done, @due_at, @created_at, @updated_at, @version, @deleted)`),
    // A new due time means a new reminder (right-hand sides see the old row values).
    updateNote: db.prepare(`UPDATE notes SET text = @text, list_type_id = @list_type_id, priority_id = @priority_id, done = @done,
                            reminded_at = CASE WHEN due_at IS @due_at THEN reminded_at ELSE NULL END, due_at = @due_at,
                            updated_at = @updated_at, version = @version, deleted = @deleted WHERE id = @id`),
    notesSince: db.prepare(`SELECT n.*, u.display_name AS author FROM notes n JOIN users u ON u.id = n.user_id
                            LEFT JOIN list_types lt ON lt.id = n.list_type_id
                            WHERE n.version > @since AND ${VISIBLE} ORDER BY n.version`),
    // Notes that changed but this user can no longer see (moved to someone's personal list):
    // tell the phone to drop them.
    hiddenSince: db.prepare(`SELECT n.id, n.version FROM notes n LEFT JOIN list_types lt ON lt.id = n.list_type_id
                             WHERE n.version > @since AND NOT ${VISIBLE}`),
  };

  // A note is visible to its author, and to everyone when it sits in a joint list.
  function canSee(note, user) {
    if (!note) return false;
    if (note.user_id === user.id) return true;
    if (!note.list_type_id) return false;
    const lt = q.listTypeById.get(note.list_type_id);
    return !!lt && lt.owner_id == null;
  }
  const canSeeListType = (lt, user) => !!lt && !lt.deleted && (lt.owner_id == null || lt.owner_id === user.id);

  function hashPassword(pw) {
    if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
    return bcrypt.hashSync(pw, 10);
  }

  function createUser({ username, password, displayName, isAdmin }) {
    if (typeof username !== 'string' || !/^[a-zA-Z0-9_.-]{2,40}$/.test(username)) {
      throw new HttpError(400, 'Username must be 2-40 letters, numbers, dots, dashes or underscores');
    }
    if (q.userByName.get(username)) throw new HttpError(409, 'That username is taken');
    const id = crypto.randomUUID();
    q.insertUser.run(id, username, (displayName || username).toString().slice(0, 80), hashPassword(password), bool(isAdmin), new Date().toISOString());
    return q.userById.get(id);
  }

  const issueToken = (user, remember = true) =>
    jwt.sign({ sub: user.id, rem: remember ? 1 : 0 }, jwtSecret, { expiresIn: remember ? TOKEN_LIFETIME : SHORT_TOKEN_LIFETIME });
  const wantsRemember = (body) => !(body && body.remember === false);

  // ---------- validation of list type / priority references ----------
  // A note may go in any joint list, or in a personal list belonging to the note's author.
  function checkListType(id, user, noteOwnerId = user.id) {
    if (id == null) return null;
    const lt = q.listTypeById.get(id);
    if (!canSeeListType(lt, user)) throw new HttpError(400, `Unknown listTypeId ${id}`);
    if (lt.owner_id != null && lt.owner_id !== noteOwnerId) throw new HttpError(400, "Can't move someone else's note into your personal list");
    return id;
  }
  function checkPriority(id) {
    if (id == null) return null;
    const p = q.priorityById.get(id);
    if (!p) throw new HttpError(400, `Unknown priorityId ${id}`);
    return id;
  }
  function checkDue(v) {
    if (v == null || v === '') return null;
    if (!isIsoDate(v)) throw new HttpError(400, 'dueAt must be a date and time');
    return new Date(v).toISOString();
  }
  function checkText(text) {
    if (text == null) return '';
    if (typeof text !== 'string') throw new HttpError(400, 'text must be a string');
    if (text.length > MAX_NOTE_LENGTH) throw new HttpError(400, `text is longer than ${MAX_NOTE_LENGTH} characters`);
    return text;
  }

  // All list type ids under (and including) a section, for "include sub-sections" filtering.
  function descendants(rootId) {
    const out = [rootId];
    for (let i = 0; i < out.length; i++) {
      for (const c of q.listTypeChildren.all(out[i])) out.push(c.id);
    }
    return out;
  }

  // =================================================================
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // ---------- the phone app (installable web app) ----------
  // The service worker carries a hash of the app files, so phones pick up a new version
  // automatically after the server image is updated.
  const appFiles = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else appFiles.push(p);
    }
  })(PUBLIC_DIR);
  const appHash = crypto.createHash('sha256');
  for (const f of appFiles.sort()) appHash.update(f).update(fs.readFileSync(f));
  const appVersion = appHash.digest('hex').slice(0, 12);
  const swSource = fs.readFileSync(path.join(PUBLIC_DIR, 'sw.js'), 'utf8').replace("'__VERSION__'", JSON.stringify(appVersion));

  app.get('/sw.js', (_req, res) => {
    res.set({ 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'service-worker-allowed': '/' });
    res.send(swSource);
  });
  app.use(express.static(PUBLIC_DIR, {
    index: 'index.html',
    setHeaders(res, file) {
      // Always check for a newer copy; the service worker does the offline caching.
      res.set('cache-control', 'no-cache');
      if (file.endsWith('.webmanifest')) res.set('content-type', 'application/manifest+json');
    },
  }));

  const route = (fn) => (req, res, next) => {
    try {
      const out = fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (e) {
      next(e);
    }
  };

  function auth(req, _res, next) {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return next(new HttpError(401, 'Not signed in'));
    try {
      const payload = jwt.verify(token, jwtSecret);
      const user = q.userById.get(payload.sub);
      if (!user) return next(new HttpError(401, 'Account no longer exists'));
      req.user = user;
      req.remember = payload.rem !== 0; // tokens from before this option count as "keep me signed in"
      next();
    } catch {
      next(new HttpError(401, 'Sign-in expired, please sign in again'));
    }
  }
  const adminOnly = (req, _res, next) => (req.user.is_admin ? next() : next(new HttpError(403, 'Admins only')));

  // ---------- public ----------
  app.get('/api/health', route(() => ({ ok: true, version: currentVersion(), app: appVersion })));

  app.get('/api/auth/status', route(() => {
    const needsSetup = q.userCount.get().n === 0;
    return { needsSetup, registrationOpen: needsSetup || allowRegistration };
  }));

  app.post('/api/auth/register', route((req) => {
    const first = q.userCount.get().n === 0;
    if (!first && !allowRegistration) throw new HttpError(403, 'Registration is closed. Ask the admin to create your account.');
    const user = createUser({ ...req.body, isAdmin: first }); // the first account becomes the admin
    return { token: issueToken(user, wantsRemember(req.body)), user: userOut(user) };
  }));

  app.post('/api/auth/login', route((req) => {
    const { username, password } = req.body || {};
    const user = typeof username === 'string' ? q.userByName.get(username) : null;
    if (!user || typeof password !== 'string' || !bcrypt.compareSync(password, user.password_hash)) {
      throw new HttpError(401, 'Wrong username or password');
    }
    return { token: issueToken(user, wantsRemember(req.body)), user: userOut(user) };
  }));

  // ---------- everything below needs a token ----------
  app.use('/api', auth);

  // Phones that chose "Keep me signed in" swap their token for a fresh one now and then, so they
  // stay signed in for as long as they're used. A short sign-in is never extended.
  app.post('/api/auth/refresh', route((req) => {
    if (!req.remember) throw new HttpError(400, 'This sign-in is not kept');
    return { token: issueToken(req.user, true) };
  }));

  app.get('/api/me', route((req) => userOut(req.user)));

  app.put('/api/me/password', route((req) => {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !bcrypt.compareSync(currentPassword, req.user.password_hash)) {
      throw new HttpError(401, 'Current password is wrong');
    }
    q.setPassword.run(hashPassword(newPassword), req.user.id);
    return { ok: true };
  }));

  app.get('/api/users', adminOnly, route(() => q.allUsers.all().map(userOut)));
  app.post('/api/users', adminOnly, route((req, res) => {
    const user = createUser(req.body || {});
    res.status(201);
    return userOut(user);
  }));

  // ---------- list types (sections / sub-sections) ----------
  app.get('/api/list-types', route((req) => q.listTypes.all(req.user.id).map(listTypeOut)));

  // { name, parentId?, sortOrder?, personal? }  personal: true = only you see it. Sub-sections of a
  // personal list are personal too.
  app.post('/api/list-types', route((req, res) => {
    const { name, parentId = null, sortOrder = 0, personal = false } = req.body || {};
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'name is required');
    let ownerId = personal ? req.user.id : null;
    if (parentId != null) {
      const parent = q.listTypeById.get(parentId);
      if (!canSeeListType(parent, req.user)) throw new HttpError(400, `Unknown parentId ${parentId}`);
      if (parent.owner_id != null) ownerId = parent.owner_id;
    }
    const id = crypto.randomUUID();
    q.insertListType.run(id, name.trim(), parentId, ownerId, Number(sortOrder) || 0, nextVersion(), new Date().toISOString());
    res.status(201);
    return listTypeOut(q.listTypeById.get(id));
  }));

  app.patch('/api/list-types/:id', route((req) => {
    const cur = q.listTypeById.get(req.params.id);
    if (!canSeeListType(cur, req.user)) throw new HttpError(404, 'List type not found');
    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name).trim() : cur.name;
    if (!name) throw new HttpError(400, 'name cannot be empty');
    const parentId = b.parentId !== undefined ? b.parentId : cur.parent_id;
    if (parentId) {
      const parent = q.listTypeById.get(parentId);
      if (!canSeeListType(parent, req.user)) throw new HttpError(400, `Unknown parentId ${parentId}`);
      if (parent.owner_id !== cur.owner_id) throw new HttpError(400, 'Joint and personal lists cannot be nested inside each other');
      if (descendants(cur.id).includes(parentId)) throw new HttpError(400, 'A section cannot be inside itself');
    }
    const sortOrder = b.sortOrder !== undefined ? Number(b.sortOrder) || 0 : cur.sort_order;
    q.updateListType.run(name, parentId, sortOrder, nextVersion(), new Date().toISOString(), cur.id);
    return listTypeOut(q.listTypeById.get(cur.id));
  }));

  // Deleting a list moves it, its sub-sections and their notes to Recently deleted for 30 days.
  const BIN_DAYS = 30;
  app.delete('/api/list-types/:id', route((req) => {
    const cur = q.listTypeById.get(req.params.id);
    if (!canSeeListType(cur, req.user)) throw new HttpError(404, 'List type not found');
    const now = new Date().toISOString();
    db.transaction(() => {
      for (const id of descendants(cur.id)) q.deleteListType.run(now, nextVersion(), now, id);
    })();
    return { ok: true, deletedAt: now };
  }));

  app.get('/api/list-types/deleted', route((req) => {
    const since = new Date(Date.now() - BIN_DAYS * 86400000).toISOString();
    return q.deletedListTypes.all(since, req.user.id).map((r) => ({
      ...listTypeOut(r), noteCount: r.note_count,
      purgeAt: new Date(Date.parse(r.deleted_at) + BIN_DAYS * 86400000).toISOString(),
    }));
  }));

  // Restore a list from Recently deleted, with the sub-sections deleted along with it.
  // If its parent list was deleted too, that comes back as well.
  app.post('/api/list-types/:id/restore', route((req) => {
    const cur = q.listTypeById.get(req.params.id);
    if (!cur || !cur.deleted || (cur.owner_id != null && cur.owner_id !== req.user.id)) throw new HttpError(404, 'Not in Recently deleted');
    const now = new Date().toISOString();
    const restored = [];
    db.transaction(() => {
      const restore = (row) => { q.restoreListType.run(nextVersion(), now, row.id); restored.push(row.id); };
      for (let p = cur.parent_id && q.listTypeById.get(cur.parent_id), i = 0; p && i < 50; p = p.parent_id && q.listTypeById.get(p.parent_id), i++) {
        if (p.deleted) restore(p);
      }
      const walk = (row) => {
        restore(row);
        for (const c of q.allChildren.all(row.id)) if (c.deleted && c.deleted_at === cur.deleted_at) walk(c);
      };
      walk(cur);
    })();
    return { ok: true, restored };
  }));

  // ---------- priorities ----------
  app.get('/api/priorities', route(() => q.priorities.all().map(priorityOut)));

  app.post('/api/priorities', route((req, res) => {
    const { name, rank = 0, color = null } = req.body || {};
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'name is required');
    const id = crypto.randomUUID();
    q.insertPriority.run(id, name.trim(), Number(rank) || 0, color, nextVersion(), new Date().toISOString());
    res.status(201);
    return priorityOut(q.priorityById.get(id));
  }));

  app.patch('/api/priorities/:id', route((req) => {
    const cur = q.priorityById.get(req.params.id);
    if (!cur || cur.deleted) throw new HttpError(404, 'Priority not found');
    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name).trim() : cur.name;
    if (!name) throw new HttpError(400, 'name cannot be empty');
    q.updatePriority.run(name, b.rank !== undefined ? Number(b.rank) || 0 : cur.rank, b.color !== undefined ? b.color : cur.color,
      nextVersion(), new Date().toISOString(), cur.id);
    return priorityOut(q.priorityById.get(cur.id));
  }));

  app.delete('/api/priorities/:id', route((req) => {
    const cur = q.priorityById.get(req.params.id);
    if (!cur || cur.deleted) throw new HttpError(404, 'Priority not found');
    q.deletePriority.run(nextVersion(), new Date().toISOString(), cur.id);
    return { ok: true };
  }));

  // ---------- notes (online use; the phone normally uses /api/sync) ----------
  // Search and filter: ?q=milk&listTypeId=..&includeSubsections=true&priorityId=a,b&done=false&owner=me|joint|personal
  app.get('/api/notes', route((req) => {
    const where = ['n.deleted = 0', VISIBLE, '(lt.id IS NULL OR lt.deleted = 0)'];
    const params = { me: req.user.id };
    const { q: text, listTypeId, priorityId, done, owner } = req.query;
    if (text) {
      where.push("n.text LIKE @text ESCAPE '\\'");
      params.text = `%${String(text).replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    }
    if (listTypeId) {
      const ids = req.query.includeSubsections === 'false' ? [String(listTypeId)] : descendants(String(listTypeId));
      where.push(`n.list_type_id IN (${ids.map((_, i) => `@lt${i}`).join(',')})`);
      ids.forEach((id, i) => (params[`lt${i}`] = id));
    }
    if (priorityId) {
      const ids = String(priorityId).split(',');
      where.push(`n.priority_id IN (${ids.map((_, i) => `@p${i}`).join(',')})`);
      ids.forEach((id, i) => (params[`p${i}`] = id));
    }
    if (done === 'true' || done === 'false') {
      where.push('n.done = @done');
      params.done = done === 'true' ? 1 : 0;
    }
    if (owner === 'me') where.push('n.user_id = @me');
    if (owner === 'joint') where.push('(n.list_type_id IS NOT NULL AND lt.owner_id IS NULL)');
    if (owner === 'personal') where.push('(lt.owner_id IS NOT NULL OR n.list_type_id IS NULL)');
    const rows = db.prepare(`
      SELECT n.*, u.display_name AS author FROM notes n
      JOIN users u ON u.id = n.user_id
      LEFT JOIN list_types lt ON lt.id = n.list_type_id
      LEFT JOIN priorities p ON p.id = n.priority_id
      WHERE ${where.join(' AND ')}
      ORDER BY n.done, COALESCE(p.rank, 999), n.updated_at DESC
      LIMIT 1000`).all(params);
    return rows.map(noteOut);
  }));

  app.post('/api/notes', route((req, res) => {
    const b = req.body || {};
    const now = new Date().toISOString();
    const id = b.id !== undefined ? b.id : crypto.randomUUID();
    if (!isUuid(id)) throw new HttpError(400, 'id must be a UUID');
    if (q.noteById.get(id)) throw new HttpError(409, 'A note with that id already exists');
    q.insertNote.run({
      id, user_id: req.user.id, text: checkText(b.text), list_type_id: checkListType(b.listTypeId ?? null, req.user),
      priority_id: checkPriority(b.priorityId ?? null), done: bool(b.done), due_at: checkDue(b.dueAt),
      created_at: isIsoDate(b.createdAt) ? b.createdAt : now, updated_at: now, version: nextVersion(), deleted: 0,
    });
    res.status(201);
    return noteOut(q.noteById.get(id));
  }));

  app.patch('/api/notes/:id', route((req) => {
    const cur = q.noteById.get(req.params.id);
    if (!canSee(cur, req.user) || cur.deleted) throw new HttpError(404, 'Note not found');
    const b = req.body || {};
    q.updateNote.run({
      id: cur.id,
      text: b.text !== undefined ? checkText(b.text) : cur.text,
      list_type_id: b.listTypeId !== undefined ? checkListType(b.listTypeId, req.user, cur.user_id) : cur.list_type_id,
      priority_id: b.priorityId !== undefined ? checkPriority(b.priorityId) : cur.priority_id,
      done: b.done !== undefined ? bool(b.done) : cur.done,
      due_at: b.dueAt !== undefined ? checkDue(b.dueAt) : cur.due_at,
      updated_at: new Date().toISOString(), version: nextVersion(), deleted: 0,
    });
    return noteOut(q.noteById.get(cur.id));
  }));

  app.delete('/api/notes/:id', route((req) => {
    const cur = q.noteById.get(req.params.id);
    if (!canSee(cur, req.user) || cur.deleted) throw new HttpError(404, 'Note not found');
    q.updateNote.run({ ...cur, updated_at: new Date().toISOString(), version: nextVersion(), deleted: 1 });
    return { ok: true };
  }));

  // ---------- Lists page: sections > sub-sections > notes ----------
  app.get('/api/lists', route((req) => {
    const types = q.listTypes.all(req.user.id);
    const notes = db.prepare(`
      SELECT n.*, u.display_name AS author FROM notes n
      JOIN users u ON u.id = n.user_id
      LEFT JOIN list_types lt ON lt.id = n.list_type_id
      LEFT JOIN priorities p ON p.id = n.priority_id
      WHERE n.deleted = 0 AND ${VISIBLE} AND (lt.id IS NULL OR lt.deleted = 0)
      ORDER BY n.done, COALESCE(p.rank, 999), n.updated_at DESC`).all({ me: req.user.id });
    const nodes = new Map(types.map((t) => [t.id, { ...listTypeOut(t), notes: [], children: [] }]));
    const roots = [];
    for (const t of types) {
      const node = nodes.get(t.id);
      if (t.parent_id && nodes.has(t.parent_id)) nodes.get(t.parent_id).children.push(node);
      else roots.push(node);
    }
    const unfiled = [];
    for (const n of notes) {
      const node = n.list_type_id && nodes.get(n.list_type_id);
      (node ? node.notes : unfiled).push(noteOut(n));
    }
    return { sections: roots, unfiled };
  }));

  // ---------- offline sync ----------
  // Pull: GET /api/sync?since=<cursor>. Returns everything that changed after the cursor,
  // including deletions (deleted: true), plus a new cursor to store on the phone.
  app.get('/api/sync', route((req) => {
    const since = Math.max(0, parseInt(req.query.since, 10) || 0);
    const cursor = currentVersion();
    const notes = q.notesSince.all({ since, me: req.user.id }).map(noteOut);
    // Changed notes this user can't see any more: the phone should drop them if it has them.
    const removed = q.hiddenSince.all({ since, me: req.user.id }).map((r) => r.id);
    return {
      cursor,
      notes,
      removedNoteIds: removed,
      listTypes: q.listTypesSince.all(since, req.user.id).map(listTypeOut),
      priorities: q.prioritiesSince.all(since).map(priorityOut),
    };
  }));

  // Push: POST /api/sync { notes: [ { id, text, listTypeId, priorityId, done, deleted,
  //                                   createdAt, updatedAt, baseVersion } ] }
  // baseVersion = the note's version the phone last saw (0 or missing for a brand-new note).
  // If the server copy changed since then, it is a conflict: the edit with the later updatedAt wins,
  // and the response says which side won so the phone can update its copy.
  app.post('/api/sync', route((req) => {
    const incoming = (req.body && req.body.notes) || [];
    if (!Array.isArray(incoming)) throw new HttpError(400, 'notes must be an array');
    if (incoming.length > MAX_SYNC_BATCH) throw new HttpError(413, `Send at most ${MAX_SYNC_BATCH} notes per request`);

    const results = [];
    db.transaction(() => {
      for (const c of incoming) {
        if (!c || !isUuid(c.id)) { results.push({ id: c && c.id, status: 'rejected', error: 'id must be a UUID' }); continue; }
        try {
          const updatedAt = isIsoDate(c.updatedAt) ? new Date(c.updatedAt).toISOString() : new Date().toISOString();
          const cur = q.noteById.get(c.id);

          if (!cur) {
            q.insertNote.run({
              id: c.id, user_id: req.user.id, text: checkText(c.text), list_type_id: checkListType(c.listTypeId ?? null, req.user),
              priority_id: checkPriority(c.priorityId ?? null), done: bool(c.done), due_at: checkDue(c.dueAt),
              created_at: isIsoDate(c.createdAt) ? c.createdAt : updatedAt, updated_at: updatedAt, version: nextVersion(), deleted: bool(c.deleted),
            });
            results.push({ id: c.id, status: 'applied', version: q.noteById.get(c.id).version });
            continue;
          }

          if (!canSee(cur, req.user)) { results.push({ id: c.id, status: 'rejected', error: 'Not your note' }); continue; }

          const base = Number(c.baseVersion) || 0;
          const conflict = cur.version > base;
          if (conflict && cur.updated_at >= updatedAt) {
            // Server copy is newer: keep it, send it back to the phone.
            results.push({ id: c.id, status: 'conflict', winner: 'server', note: noteOut({ ...cur, author: q.userById.get(cur.user_id).display_name }) });
            continue;
          }
          q.updateNote.run({
            id: c.id,
            text: c.text !== undefined ? checkText(c.text) : cur.text,
            list_type_id: c.listTypeId !== undefined ? checkListType(c.listTypeId, req.user, cur.user_id) : cur.list_type_id,
            priority_id: c.priorityId !== undefined ? checkPriority(c.priorityId) : cur.priority_id,
            done: c.done !== undefined ? bool(c.done) : cur.done,
            due_at: c.dueAt !== undefined ? checkDue(c.dueAt) : cur.due_at,
            updated_at: updatedAt, version: nextVersion(), deleted: c.deleted !== undefined ? bool(c.deleted) : cur.deleted,
          });
          const version = q.noteById.get(c.id).version;
          results.push(conflict ? { id: c.id, status: 'conflict', winner: 'client', version } : { id: c.id, status: 'applied', version });
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          results.push({ id: c.id, status: 'rejected', error: e.message });
        }
      }
    })();
    return { results, cursor: currentVersion() };
  }));

  // ---------- push notifications ----------
  // Keys that identify this server to Apple's and Google's push services. Made once, kept in the database.
  let vapid = getMeta.get('vapid');
  vapid = vapid ? JSON.parse(vapid.value) : null;
  if (!vapid) {
    vapid = webpush.generateVAPIDKeys();
    setMeta.run('vapid', JSON.stringify(vapid));
  }
  const vapidSubject = process.env.VAPID_SUBJECT || 'https://github.com/ArthXmas/Notes-server';
  const send = pushSend || ((sub, payload) => webpush.sendNotification(sub, payload, {
    TTL: 12 * 3600, vapidDetails: { subject: vapidSubject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
  }));
  const pq = {
    upsert: db.prepare(`INSERT INTO push_subscriptions(endpoint, user_id, p256dh, auth, created_at) VALUES(?,?,?,?,?)
                        ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`),
    remove: db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?'),
    forUser: db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?'),
    due: db.prepare(`SELECT n.*, lt.name AS list_name, lt.owner_id AS list_owner FROM notes n
                     LEFT JOIN list_types lt ON lt.id = n.list_type_id
                     WHERE n.due_at IS NOT NULL AND n.reminded_at IS NULL AND n.deleted = 0 AND n.done = 0
                       AND (lt.id IS NULL OR lt.deleted = 0) AND n.due_at <= @now AND n.due_at > @oldest`),
    markReminded: db.prepare('UPDATE notes SET reminded_at = ? WHERE id = ?'),
  };

  async function sendToUser(userId, message) {
    let sent = 0, failed = 0;
    for (const s of pq.forUser.all(userId)) {
      try {
        await send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(message));
        sent++;
      } catch (e) {
        failed++;
        // The phone turned notifications off or the app was removed: forget it.
        if (e && (e.statusCode === 404 || e.statusCode === 410)) pq.remove.run(s.endpoint);
        else console.error('Push failed:', (e && (e.body || e.message)) || e);
      }
    }
    return { sent, failed };
  }

  // Sends a reminder for each note that has come due (and wasn't ticked off), once.
  // Who gets it: the author, plus everyone when the note is in a shared list.
  async function runReminders(now = new Date()) {
    const due = pq.due.all({ now: now.toISOString(), oldest: new Date(now - 24 * 3600 * 1000).toISOString() });
    for (const n of due) {
      pq.markReminded.run(now.toISOString(), n.id);
      const shared = n.list_type_id && n.list_name && n.list_owner == null;
      const people = shared ? q.allUsers.all().map((u) => u.id) : [n.user_id];
      const when = new Date(n.due_at).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
      const message = {
        title: n.text.length > 80 ? n.text.slice(0, 79) + '…' : n.text,
        body: `Due ${when}${n.list_name ? ' · ' + n.list_name : ''}`,
        tag: n.id,
        url: '/#lists',
      };
      for (const id of people) await sendToUser(id, message);
    }
    return due.length;
  }

  app.get('/api/push/key', route(() => ({ publicKey: vapid.publicKey })));
  app.post('/api/push/subscribe', route((req, res) => {
    const { endpoint, keys } = req.body || {};
    if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint) || !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
      throw new HttpError(400, 'Not a valid push subscription');
    }
    pq.upsert.run(endpoint, req.user.id, keys.p256dh, keys.auth, new Date().toISOString());
    res.status(201);
    return { ok: true };
  }));
  app.post('/api/push/unsubscribe', route((req) => {
    const { endpoint } = req.body || {};
    if (typeof endpoint === 'string') pq.remove.run(endpoint);
    return { ok: true };
  }));
  app.post('/api/push/test', async (req, res, next) => {
    try {
      const r = await sendToUser(req.user.id, { title: 'Notes', body: 'Notifications are working on this phone.', tag: 'test', url: '/#home' });
      res.json(r);
    } catch (e) { next(e); }
  });

  // ---------- server version and updates (admin) ----------
  let build = {};
  try { build = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'build.json'), 'utf8')); } catch { /* local run */ }
  const pkg = require('../package.json');
  const updatesAllowed = process.env.ALLOW_CODE_UPDATES !== 'false' && zipInstall;

  app.get('/api/admin/server', adminOnly, route(() => {
    const backups = dataDir === ':memory:' ? [] : listBackups(dataDir);
    return {
      version: pkg.version, builtAt: build.builtAt || null, commit: build.commit || null,
      runningFrom: zipInstall ? 'zip' : 'image',
      updatesAllowed, backups: backups.slice(0, 20),
    };
  }));

  // Upload a notes-server zip (from GitHub Releases). It's saved in the app's folder, earlier zips
  // move to old/ (to go back to), and the server restarts; the YAML then unpacks the new zip and
  // the database is backed up before the new version starts.
  app.post('/api/admin/update', adminOnly,
    express.raw({ type: () => true, limit: '40mb' }),
    route((req) => {
      if (!updatesAllowed) throw new HttpError(403, 'Updates from the app are turned off on this server (ALLOW_CODE_UPDATES=false).');
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'No file received');
      try { readUpdateZip(req.body); } catch (e) { throw new HttpError(400, e.message); }
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const file = path.join(appFolder, `notes-server-${stamp}.zip`);
      fs.writeFileSync(file, req.body);
      // The newest zip is the one that runs; keep the others in old/ so an update can be undone.
      for (const f of fs.readdirSync(appFolder)) {
        if (!/^notes-server.*\.zip$/i.test(f) || path.join(appFolder, f) === file) continue;
        try {
          fs.mkdirSync(path.join(appFolder, 'old'), { recursive: true });
          fs.renameSync(path.join(appFolder, f), path.join(appFolder, 'old', f));
        } catch (e) {
          // Still fine: the new zip is newer, so it's the one unpacked.
          console.warn(`Couldn't move ${f} to old/:`, e.message);
        }
      }
      setTimeout(onUpdateSaved, 300);
      return { ok: true, restarting: true };
    }));

  // ---------- errors ----------
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Body is not valid JSON' });
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Server error' : err.message });
  });

  app.locals.store = store;
  app.locals.runReminders = runReminders;
  return app;
}

module.exports = { createApp };
