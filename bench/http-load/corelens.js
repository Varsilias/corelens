// Corelens with logs, HTTP metrics and HTTP traces enabled, exported over OTLP/HTTP.
const express = require('express');
const { corelens } = require('../../dist');
const {
  ExpressMetricsAdapter,
  ExpressTracingAdapter,
} = require('../../dist/adapter');
const { PORT, SINK, SERVICE_NAME, registerRoutes } = require('./shared');

const lens = corelens({
  serviceName: SERVICE_NAME,
  logs: { enabled: true, format: 'json' },
  metrics: { enabled: true, http: { enabled: true } },
  traces: { enabled: true, samplingRate: 1, http: { enabled: true } },
  export: {
    enabled: true,
    mode: 'batch',
    destination: { type: 'otlp-http', endpoint: SINK },
    signals: {
      logs: { enabled: true },
      metrics: { enabled: true, batch: { scheduledDelayMs: 5000 } },
      traces: { enabled: true },
    },
  },
  lifecycle: { handleProcessSignals: true },
});

const app = express();
new ExpressMetricsAdapter().register(app, lens.httpMetricsRecorder);
new ExpressTracingAdapter().register(app, lens.httpTracingRecorder);
registerRoutes(app, (message) => lens.logger.info(message));
app.listen(PORT);
