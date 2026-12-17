// No telemetry: one JSON log line per request to stdout.
const express = require('express');
const { registerRoutes, PORT } = require('./shared');

const app = express();
registerRoutes(app, (message) =>
  process.stdout.write(
    `${JSON.stringify({ level: 'info', message, time: Date.now() })}\n`,
  ),
);
const server = app.listen(PORT);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
