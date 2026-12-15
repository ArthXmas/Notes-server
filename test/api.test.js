'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');

let server, base;
before(async () => {
  const app = createApp({ dataDir: ':memory:', jwtSecret: 'test-secret' });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const ctx = {};

test('first account becomes admin, then registration closes', async () => {
  assert.deepStrictEqual((await call('GET', '/api/auth/status')).body, { needsSetup: true, registrationOpen: true });
  const r = await call('POST', '/api/auth/register', { body: { username: 'arthur', password: 'password123', displayName: 'Arthur' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.user.isAdmin, true);
  ctx.admin = r.body.token;
  const r2 = await call('POST', '/api/auth/register', { body: { username: 'someone', password: 'password123' } });
  assert.strictEqual(r2.status, 403);
});

test('admin creates a second user who can log in', async () => {
  const r = await call('POST', '/api/users', { token: ctx.admin, body: { username: 'sam', password: 'password456', displayName: 'Sam' } });
  assert.strictEqual(r.status, 201);
  const login = await call('POST', '/api/auth/login', { body: { username: 'Sam', password: 'password456' } });
  assert.strictEqual(login.status, 200);
  ctx.sam = login.body.token;
  assert.strictEqual((await call('POST', '/api/auth/login', { body: { username: 'sam', password: 'nope' } })).status, 401);
  assert.strictEqual((await call('GET', '/api/users', { token: ctx.sam })).status, 403);
  assert.strictEqual((await call('GET', '/api/notes')).status, 401);
});

test('default dropdown values exist', async () => {
  const lts = (await call('GET', '/api/list-types', { token: ctx.admin })).body;
  const ps = (await call('GET', '/api/priorities', { token: ctx.admin })).body;
  assert.ok(lts.length >= 3 && lts.every((l) => l.joint));
  assert.deepStrictEqual(ps.map((p) => p.name), ['High', 'Medium', 'Low']);
  ctx.shopping = lts.find((l) => l.name === 'Shopping').id;
  ctx.high = ps[0].id;
  ctx.low = ps[2].id;
});

test('sections, sub-sections and personal lists', async () => {
  const sub = await call('POST', '/api/list-types', { token: ctx.admin, body: { name: 'Groceries', parentId: ctx.shopping } });
  assert.strictEqual(sub.status, 201);
  assert.strictEqual(sub.body.joint, true);
  ctx.groceries = sub.body.id;
  const mine = await call('POST', '/api/list-types', { token: ctx.admin, body: { name: 'Arthur private', personal: true } });
  assert.strictEqual(mine.body.joint, false);
  ctx.private = mine.body.id;
  const samSees = (await call('GET', '/api/list-types', { token: ctx.sam })).body.map((l) => l.id);
  assert.ok(samSees.includes(ctx.groceries));
  assert.ok(!samSees.includes(ctx.private));
  // can't nest a section inside itself
  assert.strictEqual((await call('PATCH', `/api/list-types/${ctx.shopping}`, { token: ctx.admin, body: { parentId: ctx.groceries } })).status, 400);
});

test('joint notes are visible to everyone, personal ones only to the author', async () => {
  const a = await call('POST', '/api/notes', { token: ctx.admin, body: { text: 'Buy milk', listTypeId: ctx.groceries, priorityId: ctx.high } });
  assert.strictEqual(a.status, 201);
  ctx.milk = a.body.id;
  await call('POST', '/api/notes', { token: ctx.admin, body: { text: 'Secret plan', listTypeId: ctx.private } });
  await call('POST', '/api/notes', { token: ctx.sam, body: { text: 'Sam unfiled thought' } });
  // Sam can't file into Arthur's personal list
  assert.strictEqual((await call('POST', '/api/notes', { token: ctx.sam, body: { text: 'x', listTypeId: ctx.private } })).status, 400);

  const samNotes = (await call('GET', '/api/notes', { token: ctx.sam })).body.map((n) => n.text).sort();
  assert.deepStrictEqual(samNotes, ['Buy milk', 'Sam unfiled thought']);
  const adminNotes = (await call('GET', '/api/notes', { token: ctx.admin })).body.map((n) => n.text).sort();
  assert.deepStrictEqual(adminNotes, ['Buy milk', 'Secret plan']);
  assert.strictEqual((await call('GET', `/api/notes?q=milk`, { token: ctx.sam })).body.length, 1);
});

test('search and filters', async () => {
  await call('POST', '/api/notes', { token: ctx.sam, body: { text: 'Buy 50% off bread', listTypeId: ctx.shopping, priorityId: ctx.low } });
  const t = ctx.sam;
  assert.strictEqual((await call('GET', `/api/notes?listTypeId=${ctx.shopping}`, { token: t })).body.length, 2); // includes sub-section
  assert.strictEqual((await call('GET', `/api/notes?listTypeId=${ctx.shopping}&includeSubsections=false`, { token: t })).body.length, 1);
  assert.strictEqual((await call('GET', `/api/notes?priorityId=${ctx.high}`, { token: t })).body.length, 1);
  assert.strictEqual((await call('GET', `/api/notes?q=${encodeURIComponent('50%')}`, { token: t })).body.length, 1);
  assert.strictEqual((await call('GET', `/api/notes?owner=joint`, { token: t })).body.length, 2);
  const lists = (await call('GET', '/api/lists', { token: t })).body;
  const shopping = lists.sections.find((s) => s.id === ctx.shopping);
  assert.strictEqual(shopping.notes.length, 1);
  assert.strictEqual(shopping.children[0].notes[0].text, 'Buy milk');
  assert.strictEqual(lists.unfiled[0].text, 'Sam unfiled thought');
});

test('offline sync: push, pull, conflicts, deletes', async () => {
  // Sam's phone does a full pull
  const first = (await call('GET', '/api/sync?since=0', { token: ctx.sam })).body;
  assert.ok(first.notes.some((n) => n.text === 'Buy milk'));
  assert.ok(!first.notes.some((n) => n.text === 'Secret plan'));
  assert.ok(first.listTypes.length > 0 && first.priorities.length === 3);
  const milk = first.notes.find((n) => n.id === ctx.milk);

  // Sam was offline and created a note on the phone
  const offlineId = crypto.randomUUID();
  const push = (await call('POST', '/api/sync', { token: ctx.sam, body: { notes: [
    { id: offlineId, text: 'Eggs', listTypeId: ctx.groceries, priorityId: ctx.low, createdAt: '2026-12-13T10:00:00Z', updatedAt: '2026-12-13T10:00:00Z' },
  ] } })).body;
  assert.strictEqual(push.results[0].status, 'applied');

  // Arthur edits milk online (now), Sam edited it offline earlier -> server wins
  await call('PATCH', `/api/notes/${ctx.milk}`, { token: ctx.admin, body: { text: 'Buy oat milk' } });
  const stale = (await call('POST', '/api/sync', { token: ctx.sam, body: { notes: [
    { id: ctx.milk, text: 'Buy 2 milk', baseVersion: milk.version, updatedAt: '2026-01-01T00:00:00Z' },
  ] } })).body;
  assert.strictEqual(stale.results[0].status, 'conflict');
  assert.strictEqual(stale.results[0].winner, 'server');
  assert.strictEqual(stale.results[0].note.text, 'Buy oat milk');

  // A later offline edit wins
  const later = (await call('POST', '/api/sync', { token: ctx.sam, body: { notes: [
    { id: ctx.milk, text: 'Buy 2 oat milk', baseVersion: milk.version, updatedAt: new Date(Date.now() + 60000).toISOString() },
  ] } })).body;
  assert.strictEqual(later.results[0].winner, 'client');

  // Arthur pulls incrementally and sees Sam's changes
  const pull = (await call('GET', `/api/sync?since=${first.cursor}`, { token: ctx.admin })).body;
  const texts = pull.notes.map((n) => n.text);
  assert.ok(texts.includes('Eggs') && texts.includes('Buy 2 oat milk'));

  // Delete syncs as a tombstone
  const del = (await call('POST', '/api/sync', { token: ctx.admin, body: { notes: [
    { id: offlineId, deleted: true, baseVersion: push.results[0].version, updatedAt: new Date(Date.now() + 120000).toISOString() },
  ] } })).body;
  assert.strictEqual(del.results[0].status, 'applied');
  const pull2 = (await call('GET', `/api/sync?since=${later.cursor}`, { token: ctx.sam })).body;
  assert.strictEqual(pull2.notes.find((n) => n.id === offlineId).deleted, true);

  // Moving a note into a personal list removes it from other phones
  const own = (await call('POST', '/api/notes', { token: ctx.admin, body: { text: 'Gift idea', listTypeId: ctx.shopping } })).body;
  const c = (await call('GET', `/api/sync?since=0`, { token: ctx.sam })).body.cursor;
  await call('PATCH', `/api/notes/${own.id}`, { token: ctx.admin, body: { listTypeId: ctx.private } });
  const pull3 = (await call('GET', `/api/sync?since=${c}`, { token: ctx.sam })).body;
  assert.ok(pull3.removedNoteIds.includes(own.id));
  assert.ok(!pull3.notes.some((n) => n.id === own.id));

  // Bad input is rejected per note, not for the whole batch
  const bad = (await call('POST', '/api/sync', { token: ctx.sam, body: { notes: [{ id: 'nope' }, { id: crypto.randomUUID(), text: 'ok' }] } })).body;
  assert.deepStrictEqual(bad.results.map((r) => r.status), ['rejected', 'applied']);
});

test('REST delete and password change', async () => {
  assert.strictEqual((await call('DELETE', `/api/notes/${ctx.milk}`, { token: ctx.sam })).status, 200);
  assert.strictEqual((await call('GET', '/api/notes?q=milk', { token: ctx.admin })).body.length, 0);
  assert.strictEqual((await call('PUT', '/api/me/password', { token: ctx.sam, body: { currentPassword: 'password456', newPassword: 'newpassword1' } })).status, 200);
  assert.strictEqual((await call('POST', '/api/auth/login', { body: { username: 'sam', password: 'newpassword1' } })).status, 200);
});

test('serves the phone app, its manifest and a versioned service worker', async () => {
  const home = await fetch(base + '/');
  assert.strictEqual(home.status, 200);
  assert.match(await home.text(), /<title>Notes<\/title>/);
  const manifest = await fetch(base + '/manifest.webmanifest');
  assert.strictEqual(manifest.status, 200);
  assert.match(manifest.headers.get('content-type'), /manifest\+json/);
  assert.strictEqual((await manifest.json()).display, 'standalone');
  const sw = await fetch(base + '/sw.js');
  assert.strictEqual(sw.status, 200);
  const swText = await sw.text();
  assert.doesNotMatch(swText, /__VERSION__/);
  const health = (await call('GET', '/api/health')).body;
  assert.ok(swText.includes(health.app));
  assert.strictEqual((await fetch(base + '/icons/apple-touch-icon.png')).status, 200);
  assert.strictEqual((await call('GET', '/api/nope')).status, 401); // API paths never fall through to the app
});
