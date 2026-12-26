'use strict';
/*
 * Starts Notes. This is what the HexOS YAML runs after it has unpacked the newest zip.
 *
 * The app's folder on the server (mounted at /data) holds:
 *   notes-server*.zip   the version to run (the YAML unpacks the newest one into app/)
 *   app/                the unpacked app (replaced on every update)
 *   old/                earlier zips, to go back to
 *   server-data/        everything that must be kept: notes.db, backups/, and update bookkeeping.
 *                       A zip never contains server-data, so updates never touch it.
 */
const fs = require('fs');
const path = require('path');

const FOLDER = process.env.APP_FOLDER || '/data';
const DATA_DIR = process.env.DATA_DIR || path.join(FOLDER, 'server-data');
process.env.APP_FOLDER = FOLDER;
process.env.DATA_DIR = DATA_DIR;

const log = (...a) => console.log('[start]', ...a);
const { backupDatabase } = require('./backups');

// Installs from before server-data kept notes.db at the top of the folder. Move it (and its
// -wal/-shm files and backups) into server-data, once, before anything opens it.
function moveOldLayout() {
  const old = path.join(FOLDER, 'notes.db');
  if (!fs.existsSync(old) || fs.existsSync(path.join(DATA_DIR, 'notes.db'))) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const f of ['notes.db', 'notes.db-wal', 'notes.db-shm']) {
    const from = path.join(FOLDER, f);
    if (fs.existsSync(from)) fs.renameSync(from, path.join(DATA_DIR, f));
  }
  const oldBackups = path.join(FOLDER, 'backups');
  if (fs.existsSync(oldBackups)) {
    fs.mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
    for (const f of fs.readdirSync(oldBackups)) {
      if (f.endsWith('.db')) fs.renameSync(path.join(oldBackups, f), path.join(DATA_DIR, 'backups', `earlier-${f}`));
    }
  }
  log('Moved the existing notes database into', DATA_DIR);
}

// The first time a version runs, back up the database first, so every update keeps a copy.
function backupIfNewVersion() {
  let build = {};
  try { build = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'build.json'), 'utf8')); } catch { /* local run */ }
  const id = `${build.builtAt || ''} ${build.commit || ''}`.trim() || 'unknown';
  const marker = path.join(DATA_DIR, '.last-version');
  let last = null;
  try { last = fs.readFileSync(marker, 'utf8').trim(); } catch { /* first start */ }
  if (last === id) return;
  try {
    const file = backupDatabase(DATA_DIR, 'before-update');
    if (file) log('New version', id, '- database backed up to', file);
  } catch (e) {
    log('Could not back up the database:', e.message, '- will try again on the next start.');
    return;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(marker, id + '\n');
}

moveOldLayout();
backupIfNewVersion();
require('./server');
