'use strict';

const { createApp } = require('./app');

const port = Number(process.env.PORT) || 8080;
const app = createApp();
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`Notes server listening on port ${port}`);
});

const shutdown = () => {
  server.close(() => {
    app.locals.store.db.close();
    process.exit(0);
  });
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
