'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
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
const hoursLeft = (t) => (jwt.decode(t).exp * 1000 - Date.now()) / 3600000;

test('"Keep me signed in" (the default) gives a long sign-in that can be renewed', async () => {
  const r = await call('POST', '/api/auth/register', { body: { username: 'arthur', password: 'password123' } });
  assert.ok(hoursLeft(r.body.token) > 24 * 100);
  const login = await call('POST', '/api/auth/login', { body: { username: 'arthur', password: 'password123', remember: true } });
  await new Promise((res) => setTimeout(res, 1100)); // so the new token's times differ
  const fresh = await call('POST', '/api/auth/refresh', { token: login.body.token });
  assert.strictEqual(fresh.status, 200);
  assert.notStrictEqual(fresh.body.token, login.body.token);
  assert.ok(jwt.decode(fresh.body.token).exp > jwt.decode(login.body.token).exp);
  assert.strictEqual((await call('GET', '/api/me', { token: fresh.body.token })).status, 200);
});

test('without it, the sign-in lasts 12 hours and is never extended', async () => {
  const r = await call('POST', '/api/auth/login', { body: { username: 'arthur', password: 'password123', remember: false } });
  const h = hoursLeft(r.body.token);
  assert.ok(h > 11.9 && h <= 12, `${h} hours`);
  assert.strictEqual((await call('GET', '/api/me', { token: r.body.token })).status, 200);
  assert.strictEqual((await call('POST', '/api/auth/refresh', { token: r.body.token })).status, 400);
});

test('tokens from before this option are treated as kept, and refresh needs a valid token', async () => {
  const old = jwt.sign({ sub: (await call('POST', '/api/auth/login', { body: { username: 'arthur', password: 'password123' } })).body.user.id }, 'test-secret', { expiresIn: '180d' });
  assert.strictEqual((await call('POST', '/api/auth/refresh', { token: old })).status, 200);
  assert.strictEqual((await call('POST', '/api/auth/refresh')).status, 401);
});
