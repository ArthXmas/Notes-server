'use strict';
/*
 * Starts the notes server, updating it from a zip first if there is a new one.
 *
 * Updating works like FilmRadar: put a notes-server*.zip in the data folder (or upload one in
 * Settings > Server), then restart the app. On start this:
 *   1. finds the newest notes-server*.zip in the data folder,
 *   2. if it hasn't been unpacked yet: backs up the database to data/backups/, unpacks the zip
 *      into data/app/ (keeping the previous copy in data/app.old/),
 *   3. runs whichever copy is newer: data/app/ or the one built into the image.
 * The database (notes.db) is never touched by an update, so lists and notes are always kept.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || '/data';
const BUNDLED = path.join(__dirname, '..');
const APP_DIR = path.join(DATA_DIR, 'app');
const OLD_DIR = path.join(DATA_DIR, 'app.old');
const NEW_DIR = path.join(DATA_DIR, 'app.new');
const MARKER = path.join(APP_DIR, '.unpacked-from');
const LAST_RUN = path.join(DATA_DIR, '.last-version'); // build that ran last, to spot a new version
const KEEP_BACKUPS = 10;

const log = (...a) => console.log('[launcher]', ...a);

function buildInfo(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'build.json'), 'utf8')); } catch { return { builtAt: '' }; }
}

function newestZip() {
  let zips = [];
  try {
    zips = fs.readdirSync(DATA_DIR)
      .filter((f) => /^notes-server.*\.zip$/i.test(f))
      .map((f) => ({ file: path.join(DATA_DIR, f), stat: fs.statSync(path.join(DATA_DIR, f)) }))
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  } catch { /* no data folder yet */ }
  return zips[0] || null;
}

function backupDatabase(reason) {
  const db = path.join(DATA_DIR, 'notes.db');
  if (!fs.existsSync(db)) return null;
  const dir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T.]/g, '-').slice(0, 23);
  let dest = path.join(dir, `notes-${stamp}-${reason}.db`);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(dir, `notes-${stamp}-${reason}-${i}.db`);
  // SQLite's own backup copies a consistent snapshot, including anything still in the -wal file.
  const Database = require('better-sqlite3');
  const conn = new Database(db, { fileMustExist: true });
  conn.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  conn.close();
  const old = fs.readdirSync(dir).filter((f) => /^notes-.*\.db$/.test(f)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) fs.rmSync(path.join(dir, f), { force: true });
  return dest;
}

// Checks a zip is a notes-server update and returns its entries. Throws with a plain message if not.
function readUpdateZip(buf) {
  const AdmZip = require('adm-zip');
  let zip;
  try { zip = new AdmZip(buf); } catch { throw new Error("That file isn't a zip."); }
  const entries = zip.getEntries();
  // Accept zips with everything at the top or inside one folder (as GitHub and some zip tools make them).
  const names = entries.map((e) => e.entryName.replace(/\\/g, '/'));
  let prefix = '';
  if (!names.includes('src/server.js')) {
    const hit = names.find((n) => /^[^/]+\/src\/server\.js$/.test(n));
    if (!hit) throw new Error("That zip isn't a Notes server update (no src/server.js inside).");
    prefix = hit.slice(0, hit.indexOf('/') + 1);
  }
  for (const n of names) {
    if (n.startsWith('/') || n.split('/').includes('..')) throw new Error('That zip has unsafe file paths.');
  }
  return { zip, entries, prefix };
}

function unpack(zipFile) {
  const { entries, prefix } = readUpdateZip(fs.readFileSync(zipFile));
  fs.rmSync(NEW_DIR, { recursive: true, force: true });
  for (const e of entries) {
    const name = e.entryName.replace(/\\/g, '/');
    if (!name.startsWith(prefix)) continue;
    const rel = name.slice(prefix.length);
    if (!rel) continue;
    const dest = path.join(NEW_DIR, rel);
    if (!dest.startsWith(NEW_DIR + path.sep)) continue;
    if (e.isDirectory) { fs.mkdirSync(dest, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.getData());
  }
  if (!fs.existsSync(path.join(NEW_DIR, 'src', 'server.js'))) throw new Error('Unpacked zip has no src/server.js');
  fs.rmSync(OLD_DIR, { recursive: true, force: true });
  if (fs.existsSync(APP_DIR)) fs.renameSync(APP_DIR, OLD_DIR);
  fs.renameSync(NEW_DIR, APP_DIR);
}

let backedUp = false;
function applyUpdateIfAny() {
  const z = newestZip();
  if (!z) return;
  const sig = `${path.basename(z.file)} ${z.stat.size} ${Math.round(z.stat.mtimeMs)}`;
  let done = '';
  try { done = fs.readFileSync(MARKER, 'utf8').trim(); } catch { /* first time */ }
  if (done === sig) return;
  log('New update found:', path.basename(z.file));
  try {
    const b = backupDatabase('before-update');
    if (b) { log('Database backed up to', b); backedUp = true; }
    unpack(z.file);
    fs.writeFileSync(MARKER, sig + '\n');
    log('Update unpacked into', APP_DIR, 'built', buildInfo(APP_DIR).builtAt || '(unknown)');
  } catch (e) {
    fs.rmSync(NEW_DIR, { recursive: true, force: true });
    log('Update NOT applied:', e.message, '- carrying on with the current version.');
  }
}

function pickAppDir() {
  if (!fs.existsSync(path.join(APP_DIR, 'src', 'server.js'))) return BUNDLED;
  const zipBuilt = buildInfo(APP_DIR).builtAt;
  const imageBuilt = buildInfo(BUNDLED).builtAt;
  // A newer server image wins over an older zip, so pulling a new image also updates.
  return imageBuilt > zipBuilt ? BUNDLED : APP_DIR;
}

// A new version is about to run for the first time (a new image, e.g. from the automatic updater,
// or a new zip): back up the database first, so every update keeps a copy of all lists and notes.
function backupIfNewVersion(dir) {
  const b = buildInfo(dir);
  const id = `${b.builtAt || ''} ${b.commit || ''}`.trim() || 'unknown';
  let last = null;
  try { last = fs.readFileSync(LAST_RUN, 'utf8').trim(); } catch { /* first start with this launcher */ }
  if (last === id) return;
  if (!backedUp) {
    try {
      const file = backupDatabase('before-update');
      if (file) log(last ? 'New version' : 'Version', id, '- database backed up to', file);
    } catch (e) {
      log('Could not back up the database:', e.message, '- will try again on the next start.');
      return;
    }
  }
  try { fs.writeFileSync(LAST_RUN, id + '\n'); } catch { /* read-only data folder: try again next start */ }
}

function main() {
  applyUpdateIfAny();
  const dir = pickAppDir();
  log('Starting', dir === BUNDLED ? 'the version built into the image' : 'the version from the update zip', buildInfo(dir).builtAt || '');
  backupIfNewVersion(dir);
  process.env.NOTES_APP_DIR = dir;
  try {
    require(path.join(dir, 'src', 'server.js'));
  } catch (e) {
    if (dir === BUNDLED) throw e;
    log('The update failed to start:', e.message, '- starting the version built into the image instead.');
    process.env.NOTES_APP_DIR = BUNDLED;
    require(path.join(BUNDLED, 'src', 'server.js'));
  }
}

module.exports = { readUpdateZip, backupDatabase, DATA_DIR, main };

if (require.main === module) main();
