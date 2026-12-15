'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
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

test('setup: two users, a list with a sub-section and notes', async () => {
  ctx.admin = (await call('POST', '/api/auth/register', { body: { username: 'arthur', password: 'password123' } })).body.token;
  await call('POST', '/api/users', { token: ctx.admin, body: { username: 'sam', password: 'password456' } });
  ctx.sam = (await call('POST', '/api/auth/login', { body: { username: 'sam', password: 'password456' } })).body.token;
  ctx.trip = (await call('POST', '/api/list-types', { token: ctx.admin, body: { name: 'Trip' } })).body.id;
  ctx.packing = (await call('POST', '/api/list-types', { token: ctx.admin, body: { name: 'Packing', parentId: ctx.trip } })).body.id;
  ctx.mine = (await call('POST', '/api/list-types', { token: ctx.sam, body: { name: 'Sam only', personal: true } })).body.id;
  await call('POST', '/api/notes', { token: ctx.admin, body: { text: 'Book hotel', listTypeId: ctx.trip } });
  await call('POST', '/api/notes', { token: ctx.admin, body: { text: 'Sun cream', listTypeId: ctx.packing } });
  await call('POST', '/api/notes', { token: ctx.sam, body: { text: 'Private', listTypeId: ctx.mine } });
});

test('deleting a list bins it with its sub-sections and hides their notes', async () => {
  const d = await call('DELETE', `/api/list-types/${ctx.trip}`, { token: ctx.admin });
  assert.strictEqual(d.status, 200);
  assert.ok(d.body.deletedAt);
  const notes = (await call('GET', '/api/notes', { token: ctx.sam })).body;
  const texts = (Array.isArray(notes) ? notes : notes.notes).map((n) => n.text);
  assert.ok(!texts.includes('Book hotel') && !texts.includes('Sun cream'));
  const bin = (await call('GET', '/api/list-types/deleted', { token: ctx.sam })).body;
  const trip = bin.find((l) => l.id === ctx.trip);
  const packing = bin.find((l) => l.id === ctx.packing);
  assert.ok(trip && packing, 'both in the bin, for every user of a shared list');
  assert.strictEqual(trip.noteCount, 1);
  assert.strictEqual(packing.deletedAt, trip.deletedAt);
  const days = (Date.parse(trip.purgeAt) - Date.parse(trip.deletedAt)) / 86400000;
  assert.strictEqual(days, 30);
});

test("personal lists in the bin are only seen and restored by their owner", async () => {
  await call('DELETE', `/api/list-types/${ctx.mine}`, { token: ctx.sam });
  const adminBin = (await call('GET', '/api/list-types/deleted', { token: ctx.admin })).body;
  assert.ok(!adminBin.some((l) => l.id === ctx.mine));
  assert.strictEqual((await call('POST', `/api/list-types/${ctx.mine}/restore`, { token: ctx.admin })).status, 404);
  assert.strictEqual((await call('POST', `/api/list-types/${ctx.mine}/restore`, { token: ctx.sam })).status, 200);
});

test('restoring a sub-section brings back its parent; restoring a list brings back its notes', async () => {
  const r = await call('POST', `/api/list-types/${ctx.packing}/restore`, { token: ctx.sam });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.restored.sort(), [ctx.trip, ctx.packing].sort());
  const notes = (await call('GET', '/api/notes', { token: ctx.admin })).body;
  const texts = (Array.isArray(notes) ? notes : notes.notes).map((n) => n.text);
  assert.ok(texts.includes('Book hotel') && texts.includes('Sun cream'));
  assert.strictEqual((await call('GET', '/api/list-types/deleted', { token: ctx.admin })).body.length, 0);
  assert.strictEqual((await call('POST', `/api/list-types/${ctx.trip}/restore`, { token: ctx.admin })).status, 404);
});

test('a sub-section deleted on its own stays binned when its parent is deleted and restored later', async () => {
  await call('DELETE', `/api/list-types/${ctx.packing}`, { token: ctx.admin });
  await new Promise((r) => setTimeout(r, 5));
  await call('DELETE', `/api/list-types/${ctx.trip}`, { token: ctx.admin });
  const r = await call('POST', `/api/list-types/${ctx.trip}/restore`, { token: ctx.admin });
  assert.deepStrictEqual(r.body.restored, [ctx.trip]);
  const bin = (await call('GET', '/api/list-types/deleted', { token: ctx.admin })).body;
  assert.deepStrictEqual(bin.map((l) => l.id), [ctx.packing]);
});
