'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createApp } = require('../src/app');

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

let server, base;
before(async () => {
  server = createApp({ dataDir: ':memory:', jwtSecret: 'test-secret' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

// Runs skins.js the way the page does, with just enough of a browser around it.
function load(stored) {
  const attrs = {};
  const meta = { content: '' };
  const store = { ...(stored ? { 'notes-skin': stored } : {}) };
  const window = {};
  vm.runInNewContext(pub('skins.js'), {
    window,
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    document: {
      documentElement: { setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; } },
      querySelector: () => meta,
    },
  });
  return { Skins: window.Skins, attrs, meta, store };
}

test('Original is the default, and an unknown skin falls back to it', () => {
  for (const stored of [undefined, 'no-such-skin']) {
    const { Skins, attrs, meta } = load(stored);
    assert.strictEqual(Skins.current.id, 'original');
    assert.deepStrictEqual(attrs, {});
    assert.strictEqual(meta.content, '#F6F5F2');
  }
});

test('choosing a skin is remembered on the phone, and Original undoes it', () => {
  const a = load();
  a.Skins.choose('ticket');
  assert.strictEqual(a.attrs['data-skin'], 'ticket');
  assert.strictEqual(a.store['notes-skin'], 'ticket');
  assert.strictEqual(load(a.store['notes-skin']).attrs['data-skin'], 'ticket');
  a.Skins.choose('original');
  assert.deepStrictEqual(a.attrs, {});
});

test('there are ten skins besides Original, each with its own styles', () => {
  const { Skins } = load();
  const css = pub('skins.css');
  const ids = Skins.all.map((s) => s.id).filter((id) => id !== 'original');
  assert.strictEqual(new Set(ids).size, 10);
  for (const id of ids) assert.ok(css.includes(`html[data-skin="${id}"] {`), id);
  for (const [, id] of css.matchAll(/data-skin="(\w+)"/g)) assert.ok(ids.includes(id), `unknown skin ${id} in skins.css`);
});

test('skins.css never touches Original', () => {
  const css = pub('skins.css').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@font-face\s*\{[^}]*\}/g, '');
  for (const [, sel] of css.matchAll(/([^{}]+)\{/g)) {
    if (sel.trim().startsWith('@')) continue;
    assert.match(sel.trim(), /^html(\[data-skin|:is\(\[data-skin)/);
  }
});

test('every file the phone keeps for offline use is served, fonts included', async () => {
  const sw = await (await fetch(base + '/sw.js')).text();
  const list = (name) => vm.runInNewContext(sw.match(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\][^;]*);`))[1]);
  const shell = list('SHELL');
  const fonts = list('FONTS');
  assert.ok(shell.includes('/skins.js') && shell.includes('/skins.css'));
  for (const u of [...shell, ...fonts]) assert.strictEqual((await fetch(base + u)).status, 200, u);
  const used = [...pub('skins.css').matchAll(/url\((\/fonts\/[^)]+)\)/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(used)].sort(), [...fonts].sort());
  assert.match((await fetch(base + fonts[0])).headers.get('content-type'), /font\/woff2/);
});
