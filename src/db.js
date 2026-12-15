'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

-- List types are the "sections" of the Lists page. parent_id makes a sub-section.
-- owner_id NULL = joint list everyone sees; owner_id set = personal list only that user sees.
CREATE TABLE IF NOT EXISTS list_types (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  parent_id   TEXT REFERENCES list_types(id),
  owner_id    TEXT REFERENCES users(id),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  version     INTEGER NOT NULL,
  updated_at  TEXT NOT NULL,
  deleted     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS priorities (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  rank        INTEGER NOT NULL DEFAULT 0,   -- lower = more important
  color       TEXT,
  version     INTEGER NOT NULL,
  updated_at  TEXT NOT NULL,
  deleted     INTEGER NOT NULL DEFAULT 0
);

-- Note ids are UUIDs generated on the phone so notes can be created offline.
-- Who can see a note follows its list: joint list = everyone, personal list or no list = only the author.
CREATE TABLE IF NOT EXISTS notes (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  text          TEXT NOT NULL DEFAULT '',
  list_type_id  TEXT REFERENCES list_types(id),
  priority_id   TEXT REFERENCES priorities(id),
  done          INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,               -- client time
  updated_at    TEXT NOT NULL,               -- client time of last edit (used for conflicts)
  version       INTEGER NOT NULL,            -- server change counter (used for sync)
  deleted       INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_notes_version ON notes(version);
CREATE INDEX IF NOT EXISTS idx_notes_user ON notes(user_id);
CREATE INDEX IF NOT EXISTS idx_list_types_version ON list_types(version);
CREATE INDEX IF NOT EXISTS idx_priorities_version ON priorities(version);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const DEFAULT_LIST_TYPES = ['To do', 'Shopping', 'Ideas', 'General'];
const DEFAULT_PRIORITIES = [
  { name: 'High', rank: 1, color: '#d9534f' },
  { name: 'Medium', rank: 2, color: '#f0ad4e' },
  { name: 'Low', rank: 3, color: '#5bc0de' },
];

function open(dataDir) {
  let file;
  if (dataDir === ':memory:') {
    file = ':memory:';
  } else {
    fs.mkdirSync(dataDir, { recursive: true });
    file = path.join(dataDir, 'notes.db');
  }
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);

  // ---- upgrades for databases made by older versions ----
  const noteCols = db.prepare('PRAGMA table_info(notes)').all().map((c) => c.name);
  if (!noteCols.includes('due_at')) db.exec('ALTER TABLE notes ADD COLUMN due_at TEXT');           // when the note is due (ISO time)
  const listCols = db.prepare('PRAGMA table_info(list_types)').all().map((c) => c.name);
  if (!listCols.includes('deleted_at')) db.exec('ALTER TABLE list_types ADD COLUMN deleted_at TEXT'); // for Recently deleted
  if (!noteCols.includes('reminded_at')) db.exec('ALTER TABLE notes ADD COLUMN reminded_at TEXT'); // when its reminder was sent
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_notes_due ON notes(due_at);
    -- One row per phone that has turned on notifications.
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint    TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id),
      p256dh      TEXT NOT NULL,
      auth        TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );
  `);

  const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMeta = db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );

  // A single, server-wide change counter. Every write gets the next number,
  // so a phone only has to remember the highest number it has seen.
  const nextVersion = () => {
    const row = getMeta.get('version');
    const v = (row ? Number(row.value) : 0) + 1;
    setMeta.run('version', String(v));
    return v;
  };
  const currentVersion = () => {
    const row = getMeta.get('version');
    return row ? Number(row.value) : 0;
  };

  // Seed default dropdown values on first run.
  if (!getMeta.get('seeded')) {
    const now = new Date().toISOString();
    db.transaction(() => {
      DEFAULT_LIST_TYPES.forEach((name, i) => {
        db.prepare(
          'INSERT INTO list_types(id, name, parent_id, sort_order, version, updated_at) VALUES(?,?,?,?,?,?)'
        ).run(crypto.randomUUID(), name, null, i, nextVersion(), now);
      });
      DEFAULT_PRIORITIES.forEach((p) => {
        db.prepare(
          'INSERT INTO priorities(id, name, rank, color, version, updated_at) VALUES(?,?,?,?,?,?)'
        ).run(crypto.randomUUID(), p.name, p.rank, p.color, nextVersion(), now);
      });
      setMeta.run('seeded', '1');
    })();
  }

  return { db, nextVersion, currentVersion, getMeta, setMeta };
}

module.exports = { open };
