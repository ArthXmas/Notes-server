'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const AdmZip = require('adm-zip');
const { createApp } = require('../src/app');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-update-'));
let server, base, restarts = 0, token;

function makeZip({ folder = '', builtAt = '2099-01-01T00:00:00Z', serverJs } = {}) {
  const z = new AdmZip();
  z.addFile(`${folder}src/server.js`, Buffer.from(serverJs || "require('fs').writeFileSync(process.env.DATA_DIR + '/started-from', process.env.NOTES_APP_DIR);"));
  z.addFile(`${folder}build.json`, Buffer.from(JSON.stringify({ builtAt })));
  z.addFile(`${folder}public/index.html`, Buffer.from('<p>new</p>'));
  return z.toBuffer();
}

before(async () => {
  const app = createApp({ dataDir, jwtSecret: 'test-secret', onUpdateSaved: () => restarts++ });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(base + '/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'arthur', password: 'password123' }),
  });
  token = (await r.json()).token;
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const upload = (buf, t = token) => fetch(base + '/api/admin/update', {
  method: 'POST', headers: { 'content-type': 'application/zip', authorization: `Bearer ${t}` }, body: buf,
});

test('admin can see the server version', async () => {
  const r = await fetch(base + '/api/admin/server', { headers: { authorization: `Bearer ${token}` } });
  const b = await r.json();
  assert.strictEqual(r.status, 200);
  assert.strictEqual(b.updatesAllowed, true);
  assert.strictEqual(b.runningFrom, 'image');
  assert.ok(b.version);
});

test('rejects files that are not a notes-server update', async () => {
  let r = await upload(Buffer.from('hello'));
  assert.strictEqual(r.status, 400);
  const other = new AdmZip(); other.addFile('readme.txt', Buffer.from('x'));
  r = await upload(other.toBuffer());
  assert.strictEqual(r.status, 400);
  assert.match((await r.json()).error, /src\/server\.js/);
  // adm-zip cleans paths when adding, so write a safe name and swap in "../" afterwards.
  const bad = new AdmZip(); bad.addFile('src/server.js', Buffer.from('')); bad.addFile('zz/evil.js', Buffer.from('x'));
  r = await upload(Buffer.from(bad.toBuffer().toString('latin1').split('zz/evil.js').join('../evil.js'), 'latin1'));
  assert.strictEqual(r.status, 400);
  assert.strictEqual(restarts, 0);
});

test('saves an uploaded update, keeps only the newest, and asks the server to restart', async () => {
  fs.writeFileSync(path.join(dataDir, 'notes-server-old.zip'), 'old');
  const r = await upload(makeZip({ folder: 'notes-server/' }));
  assert.strictEqual(r.status, 200);
  const zips = fs.readdirSync(dataDir).filter((f) => f.endsWith('.zip'));
  assert.strictEqual(zips.length, 1);
  assert.notStrictEqual(zips[0], 'notes-server-old.zip');
  await new Promise((res) => setTimeout(res, 400));
  assert.strictEqual(restarts, 1);
});

test('launcher backs up the database, unpacks the zip and starts it, keeping notes.db', () => {
  const dbBefore = fs.readFileSync(path.join(dataDir, 'notes.db'));
  const run = () => execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'launcher.js')], {
    env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8',
  });
  const out = run();
  assert.match(out, /New update found/);
  assert.strictEqual(fs.readFileSync(path.join(dataDir, 'started-from'), 'utf8'), path.join(dataDir, 'app'));
  assert.ok(fs.existsSync(path.join(dataDir, 'app', 'public', 'index.html')));
  const backups = fs.readdirSync(path.join(dataDir, 'backups'));
  assert.strictEqual(backups.length, 1);
  assert.ok(fs.statSync(path.join(dataDir, 'backups', backups[0])).size > 0);
  assert.ok(fs.readFileSync(path.join(dataDir, 'notes.db')).length >= dbBefore.length * 0.5, 'database left in place');
  // A second start doesn't unpack or back up again.
  assert.doesNotMatch(run(), /New update found/);
  assert.strictEqual(fs.readdirSync(path.join(dataDir, 'backups')).length, 1);
});

test('a new version arriving any other way (like a new image) is backed up once before it starts', () => {
  const run = () => execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'launcher.js')], {
    env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8',
  });
  const count = () => fs.readdirSync(path.join(dataDir, 'backups')).length;
  const before = count();
  // Pretend an older version ran last time, as after the updater pulls a new image.
  fs.writeFileSync(path.join(dataDir, '.last-version'), '2020-01-01T00:00:00Z old\n');
  assert.match(run(), /New version .* database backed up/);
  assert.strictEqual(count(), before + 1);
  run();
  assert.strictEqual(count(), before + 1, 'no second backup for the same version');
});

test('launcher falls back to the built-in version if the update fails to start', () => {
  fs.rmSync(path.join(dataDir, 'started-from'), { force: true });
  for (const f of fs.readdirSync(dataDir)) if (f.endsWith('.zip')) fs.rmSync(path.join(dataDir, f));
  fs.writeFileSync(path.join(dataDir, 'notes-server-broken.zip'), makeZip({ serverJs: "throw new Error('boom')" }));
  // Point the built-in copy at a stub so the test doesn't start a real server.
  const out = execFileSync(process.execPath, ['-e', `
    const Module = require('module'); const orig = Module._load;
    Module._load = function (req, parent, isMain) {
      if (req === ${JSON.stringify(path.join(__dirname, '..', 'src', 'server.js'))}) { console.log('BUILT-IN STARTED'); return {}; }
      return orig.apply(this, arguments);
    };
    process.argv[1] = ${JSON.stringify(path.join(__dirname, '..', 'src', 'launcher.js'))};
    require.main = undefined;
    const l = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'launcher.js'))});
    l.main();
  `], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' });
  assert.match(out, /failed to start/);
  assert.match(out, /BUILT-IN STARTED/);
});
