'use strict';

const { createApp } = require('./app');
const { dailyBackup } = require('./backups');

const port = Number(process.env.PORT) || 8080;
// After an update zip is uploaded, exit; Docker restarts the app and the YAML unpacks it.
const app = createApp({ onUpdateSaved: () => { console.log('Update received, restarting'); shutdown(); } });
const dataDir = process.env.DATA_DIR || './data';
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`Notes server listening on port ${port}`);
});

// Check for notes that have come due once a minute and send their reminders.
const remind = () => app.locals.runReminders().catch((e) => console.error('Reminders failed:', e));
const reminderTimer = setInterval(remind, 60 * 1000);
setTimeout(remind, 5000);

// A copy of the database once a day (the last 14 are kept in backups/).
const daily = () => {
  try {
    const f = dailyBackup(dataDir, app.locals.store.db);
    if (f) console.log('Daily backup saved:', f);
  } catch (e) { console.error('Daily backup failed:', e.message); }
};
const backupTimer = setInterval(daily, 60 * 60 * 1000);
setTimeout(daily, 10000);

const shutdown = () => {
  clearInterval(reminderTimer);
  clearInterval(backupTimer);
  setTimeout(() => process.exit(0), 3000).unref(); // don't wait forever on open connections
  server.close(() => {
    app.locals.store.db.close();
    process.exit(0);
  });
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
