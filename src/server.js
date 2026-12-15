'use strict';

const { createApp } = require('./app');

const port = Number(process.env.PORT) || 8080;
// After an update zip is uploaded, exit; Docker restarts the app and the launcher unpacks it.
const app = createApp({ onUpdateSaved: () => { console.log('Update received, restarting'); shutdown(); } });
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`Notes server listening on port ${port}`);
});

// Check for notes that have come due once a minute and send their reminders.
const remind = () => app.locals.runReminders().catch((e) => console.error('Reminders failed:', e));
const reminderTimer = setInterval(remind, 60 * 1000);
setTimeout(remind, 5000);

const shutdown = () => {
  clearInterval(reminderTimer);
  setTimeout(() => process.exit(0), 3000).unref(); // don't wait forever on open connections
  server.close(() => {
    app.locals.store.db.close();
    process.exit(0);
  });
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
