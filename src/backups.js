'use strict';
/*
 * Copies of the database, kept in <data>/backups:
 *   daily-YYYY-MM-DD.db            one a day while the app runs, the last 14 kept
 *   before-update-<time>.db        before a new version starts for the first time, the last 5 kept
 * Each is a complete SQLite file. To roll back: stop the app, copy one over server-data/notes.db, start.
 */
const fs = require('fs');
const path = require('path');

const KEEP = { daily: 14, 'before-update': 5 };

const dirOf = (dataDir) => path.join(dataDir, 'backups');
const stamp = () => new Date().toISOString().replace(/[:T.]/g, '-').slice(0, 23);

function prune(dataDir, kind) {
  const keep = KEEP[kind] || 5;
  const files = fs.readdirSync(dirOf(dataDir)).filter((f) => f.startsWith(kind + '-') && f.endsWith('.db')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dirOf(dataDir), f), { force: true });
}

// Writes a consistent copy of notes.db (anything still in the -wal file included). Pass an open
// better-sqlite3 connection to use it, or none to open the file just for the copy.
function backupDatabase(dataDir, kind, { db = null, name = null } = {}) {
  const src = path.join(dataDir, 'notes.db');
  if (!db && !fs.existsSync(src)) return null;
  fs.mkdirSync(dirOf(dataDir), { recursive: true });
  const base = path.join(dirOf(dataDir), (name || `${kind}-${stamp()}.db`).replace(/\.db$/, ''));
  let dest = base + '.db';
  for (let i = 2; fs.existsSync(dest); i++) dest = `${base}-${i}.db`;
  let conn = db;
  if (!conn) { const Database = require('better-sqlite3'); conn = new Database(src, { fileMustExist: true }); }
  try { conn.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`); } finally { if (!db) conn.close(); }
  prune(dataDir, kind);
  return dest;
}

// One backup a day: makes today's if it isn't there yet.
function dailyBackup(dataDir, db) {
  const name = `daily-${new Date().toISOString().slice(0, 10)}.db`;
  if (fs.existsSync(path.join(dirOf(dataDir), name))) return null;
  return backupDatabase(dataDir, 'daily', { db, name });
}

function listBackups(dataDir) {
  try { return fs.readdirSync(dirOf(dataDir)).filter((f) => f.endsWith('.db')).sort().reverse(); } catch { return []; }
}

module.exports = { backupDatabase, dailyBackup, listBackups, KEEP };
