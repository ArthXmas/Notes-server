'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');

const pushed = [];
let app, server, base;
before(async () => {
  app = createApp({
    dataDir: ':memory:', jwtSecret: 'test-secret',
    pushSend: async (sub, payload) => {
      if (sub.endpoint.includes('gone')) { const e = new Error('Gone'); e.statusCode = 410; throw e; }
      pushed.push({ endpoint: sub.endpoint, ...JSON.parse(payload) });
    },
  });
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
const sub = (name) => ({ endpoint: `https://push.example/${name}`, keys: { p256dh: 'p', auth: 'a' } });

test('due dates are stored, synced, and send one reminder each', async () => {
  const admin = (await call('POST', '/api/auth/register', { body: { username: 'arthur', password: 'password123', displayName: 'Arthur' } })).body.token;
  await call('POST', '/api/users', { token: admin, body: { username: 'jo', password: 'password123', displayName: 'Jo' } });
  const jo = (await call('POST', '/api/auth/login', { body: { username: 'jo', password: 'password123' } })).body.token;

  assert.match((await call('GET', '/api/push/key', { token: admin })).body.publicKey, /^[A-Za-z0-9_-]{60,}$/);
  assert.strictEqual((await call('POST', '/api/push/subscribe', { token: admin, body: sub('arthur-phone') })).status, 201);
  assert.strictEqual((await call('POST', '/api/push/subscribe', { token: jo, body: sub('jo-phone') })).status, 201);
  await call('POST', '/api/push/subscribe', { token: jo, body: sub('jo-gone') });
  assert.strictEqual((await call('POST', '/api/push/subscribe', { token: jo, body: { endpoint: 'nope' } })).status, 400);

  const types = (await call('GET', '/api/list-types', { token: admin })).body;
  const shopping = types.find((t) => t.name === 'Shopping').id;
  const mine = (await call('POST', '/api/list-types', { token: admin, body: { name: 'Mine', personal: true } })).body.id;

  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();
  const sharedId = crypto.randomUUID(), personalId = crypto.randomUUID(), laterId = crypto.randomUUID();
  const r = await call('POST', '/api/sync', { token: admin, body: { notes: [
    { id: sharedId, text: 'Buy milk', listTypeId: shopping, dueAt: iso(-60_000) },
    { id: personalId, text: 'Call the dentist', listTypeId: mine, dueAt: iso(-30_000) },
    { id: laterId, text: 'Later thing', listTypeId: shopping, dueAt: iso(3600_000) },
  ] } });
  assert.deepStrictEqual(r.body.results.map((x) => x.status), ['applied', 'applied', 'applied']);
  const pulled = (await call('GET', '/api/sync?since=0', { token: jo })).body.notes;
  assert.strictEqual(pulled.find((n) => n.id === sharedId).dueAt, iso(-60_000));
  assert.strictEqual((await call('POST', '/api/sync', { token: admin, body: { notes: [{ id: crypto.randomUUID(), text: 'x', dueAt: 'soon' }] } })).body.results[0].status, 'rejected');

  assert.strictEqual(await app.locals.runReminders(new Date(now)), 2);
  // Shared note: both people. Personal note: only Arthur. The dead subscription is dropped.
  const to = (id) => pushed.filter((p) => p.tag === id).map((p) => p.endpoint).sort();
  assert.deepStrictEqual(to(sharedId), ['https://push.example/arthur-phone', 'https://push.example/jo-phone']);
  assert.deepStrictEqual(to(personalId), ['https://push.example/arthur-phone']);
  assert.strictEqual(pushed.find((p) => p.tag === sharedId).title, 'Buy milk');
  assert.match(pushed.find((p) => p.tag === sharedId).body, /^Due .+ · Shopping$/);

  // Only once.
  assert.strictEqual(await app.locals.runReminders(new Date(now)), 0);
  // Moving the due time sets a new reminder; ticking it off cancels it.
  await call('PATCH', `/api/notes/${sharedId}`, { token: admin, body: { dueAt: iso(120_000) } });
  await call('PATCH', `/api/notes/${laterId}`, { token: admin, body: { done: true } });
  assert.strictEqual(await app.locals.runReminders(new Date(now + 7200_000)), 1);
  assert.strictEqual(pushed.filter((p) => p.tag === laterId).length, 0);

  // Test button.
  const t = (await call('POST', '/api/push/test', { token: jo })).body;
  assert.deepStrictEqual(t, { sent: 1, failed: 0 });
  await call('POST', '/api/push/unsubscribe', { token: jo, body: sub('jo-phone') });
  assert.deepStrictEqual((await call('POST', '/api/push/test', { token: jo })).body, { sent: 0, failed: 0 });
});
