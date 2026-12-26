'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { backupDatabase, dailyBackup, listBackups } = require('../src/backups');

test('keeps the last 5 update backups and one daily backup per day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-bk-'));
  const db = new Database(path.join(dir, 'notes.db'));
  db.exec("CREATE TABLE t(x); INSERT INTO t VALUES (1);");
  for (let i = 0; i < 7; i++) backupDatabase(dir, 'before-update', { db });
  assert.strictEqual(listBackups(dir).filter((f) => f.startsWith('before-update-')).length, 5);
  assert.ok(dailyBackup(dir, db));
  assert.strictEqual(dailyBackup(dir, db), null, 'only one a day');
  const daily = listBackups(dir).find((f) => f.startsWith('daily-'));
  assert.strictEqual(new Database(path.join(dir, 'backups', daily)).prepare('SELECT x FROM t').get().x, 1);
  // 20 old dailies -> trimmed to 14 on the next one
  for (let d = 1; d <= 20; d++) fs.writeFileSync(path.join(dir, 'backups', `daily-2020-01-${String(d).padStart(2, '0')}.db`), '');
  fs.rmSync(path.join(dir, 'backups', daily));
  dailyBackup(dir, db);
  assert.strictEqual(listBackups(dir).filter((f) => f.startsWith('daily-')).length, 14);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
