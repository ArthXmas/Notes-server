'use strict';
// The HexOS install: the YAML's start command unpacks the newest zip, start.js moves old data into
// server-data and backs up, and Settings > Server can upload a new zip.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const AdmZip = require('adm-zip');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-folder-'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));

// The start command exactly as written in docker-compose.hexos.yml, pointed at a temp folder.
function yamlStartScript() {
  const yaml = fs.readFileSync(path.join(ROOT, 'docker-compose.hexos.yml'), 'utf8');
  const block = yaml.split('    command:\n      - |\n')[1].split('\n  tailscale:')[0];
  return block.split('\n').map((l) => l.replace(/^ {8}/, '')).join('\n')
    .replace(/\$\$/g, '$').replace('cd /data', `cd '${folder}'`);
}

function makeZip(name, { builtAt = new Date().toISOString(), broken = false } = {}) {
  const z = new AdmZip();
  for (const dir of ['src', 'public']) z.addLocalFolder(path.join(ROOT, dir), dir);
  z.addLocalFile(path.join(ROOT, 'package.json'));
  z.addFile('build.json', Buffer.from(JSON.stringify({ version: 'test', builtAt, commit: name })));
  let buf = z.toBuffer();
  if (broken) buf = buf.subarray(0, Math.floor(buf.length / 2));
  fs.writeFileSync(path.join(folder, name), buf);
  return buf;
}

// Runs the start command until the server says it's listening (or the script ends), then stops it.
function start({ port = 0 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', yamlStartScript()], {
      env: { ...process.env, APP_FOLDER: folder, DATA_DIR: path.join(folder, 'server-data'), PORT: String(port), NODE_PATH: path.join(ROOT, 'node_modules') },
    });
    let out = '';
    const done = () => { child.kill('SIGTERM'); };
    const onData = (d) => {
      out += d;
      const m = out.match(/listening on port (\d+)/);
      if (m && !child.port) { child.port = Number(m[1]); resolve({ out, child, stop: () => new Promise((r) => { child.once('exit', r); done(); }) }); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', () => resolve({ out, child, stop: async () => {} }));
  });
}

test('an existing install keeps its notes: notes.db moves into server-data and is backed up', async () => {
  // The old layout: notes.db at the top of the folder, with a note in it.
  const db = new Database(path.join(folder, 'notes.db'));
  db.exec("CREATE TABLE keepme(x TEXT); INSERT INTO keepme VALUES ('my list');");
  db.close();
  makeZip('notes-server.zip');
  const s = await start();
  await s.stop();
  assert.match(s.out, /Unpacking notes-server\.zip/);
  assert.match(s.out, /Moved the existing notes database/);
  assert.ok(!fs.existsSync(path.join(folder, 'notes.db')));
  const moved = new Database(path.join(folder, 'server-data', 'notes.db'));
  assert.strictEqual(moved.prepare('SELECT x FROM keepme').get().x, 'my list');
  assert.ok(moved.prepare("SELECT name FROM sqlite_master WHERE name = 'notes'").get(), 'app tables added alongside');
  moved.close();
  const backups = fs.readdirSync(path.join(folder, 'server-data', 'backups'));
  assert.ok(backups.some((f) => f.startsWith('before-update-')));
});

test('a restart with the same zip does not unpack or back up again', async () => {
  const count = () => fs.readdirSync(path.join(folder, 'server-data', 'backups')).filter((f) => f.startsWith('before-update-')).length;
  const before = count();
  const s = await start();
  await s.stop();
  assert.doesNotMatch(s.out, /Unpacking/);
  assert.strictEqual(count(), before);
});

test('a damaged zip is ignored and the installed version keeps running', async () => {
  fs.renameSync(path.join(folder, 'notes-server.zip'), path.join(folder, 'notes-server-good.zip'));
  await new Promise((r) => setTimeout(r, 20));
  makeZip('notes-server-broken.zip', { broken: true });
  const s = await start();
  await s.stop();
  assert.match(s.out, /damaged/);
  assert.match(s.out, /listening/);
  fs.rmSync(path.join(folder, 'notes-server-broken.zip'));
});

test('with no zip and no app, it says what to do', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-empty-'));
  const script = yamlStartScript().replace(`cd '${folder}'`, `cd '${empty}'`).replace('sleep 60', 'sleep 0');
  let out = '';
  try { execFileSync('sh', ['-c', script], { encoding: 'utf8' }); } catch (e) { out = e.stdout; }
  assert.match(out, /Copy notes-server\.zip into this app's folder/);
  fs.rmSync(empty, { recursive: true, force: true });
});

test('a new version is unpacked, backed up first, and the previous zip can be uploaded from Settings', async () => {
  const s = await start();
  const base = `http://127.0.0.1:${s.child.port}`;
  const j = (r) => r.json();
  const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'arthur', password: 'password123' }) }).then(j);
  const auth = { authorization: `Bearer ${reg.token}` };
  const info = await fetch(base + '/api/admin/server', { headers: auth }).then(j);
  assert.strictEqual(info.runningFrom, 'zip');
  assert.strictEqual(info.updatesAllowed, true);
  // Not a Notes zip
  const other = new AdmZip(); other.addFile('readme.txt', Buffer.from('x'));
  assert.strictEqual((await fetch(base + '/api/admin/update', { method: 'POST', headers: { ...auth, 'content-type': 'application/zip' }, body: other.toBuffer() })).status, 400);
  // A real one: saved, the earlier zip goes to old/, and the server exits to restart.
  const z = new AdmZip(path.join(folder, 'notes-server-good.zip'));
  z.updateFile('build.json', Buffer.from(JSON.stringify({ version: 'test', builtAt: new Date().toISOString(), commit: 'newer' })));
  const exited = new Promise((r) => s.child.once('exit', r));
  const up = await fetch(base + '/api/admin/update', { method: 'POST', headers: { ...auth, 'content-type': 'application/zip' }, body: z.toBuffer() });
  assert.strictEqual(up.status, 200);
  await exited;
  assert.deepStrictEqual(fs.readdirSync(path.join(folder, 'old')), ['notes-server-good.zip']);
  const backupsBefore = fs.readdirSync(path.join(folder, 'server-data', 'backups')).length;
  const s2 = await start();
  await s2.stop();
  assert.match(s2.out, /Unpacking notes-server-\d/);
  assert.match(s2.out, /New version .*newer/);
  assert.strictEqual(fs.readdirSync(path.join(folder, 'server-data', 'backups')).length, backupsBefore + 1);
  assert.ok(fs.existsSync(path.join(folder, 'server-data', 'notes.db')));
});
