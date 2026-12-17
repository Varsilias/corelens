// A standard OpenTelemetry Node.js SDK setup: NodeSDK + auto-instrumentations,
// exporting traces, metrics and logs over OTLP/HTTP with the SDK's default batching.
// The SDK must start before express is required so the instrumentations can patch it.
const { NodeSDK } = require('@opentelemetry/sdk-node');
const {
  getNodeAutoInstrumentations,
} = require('@opentelemetry/auto-instrumentations-node');
const {
  OTLPTraceExporter,
} = require('@opentelemetry/exporter-trace-otlp-http');
const {
  OTLPMetricExporter,
} = require('@opentelemetry/exporter-metrics-otlp-http');
const { OTLPLogExporter } = require('@opentelemetry/exporter-logs-otlp-http');
const { PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
const { BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs');
const { logs } = require('@opentelemetry/api');
const { PORT, SINK, SERVICE_NAME, registerRoutes } = require('./shared');

// @opentelemetry/sdk-logs 3.x takes `{ exporter }`; earlier versions take the exporter itself.
// Passing the wrong shape doesn't throw: every export fails internally and logs are dropped.
function batchLogProcessor(exporter) {
  let major = 0;
  try {
    major = Number(
      require('@opentelemetry/sdk-logs/package.json').version.split('.')[0],
    );
  } catch {
    // package.json not exported; assume the current API
    major = 3;
  }
  return major >= 3
    ? new BatchLogRecordProcessor({ exporter })
    : new BatchLogRecordProcessor(exporter);
}

const sdk = new NodeSDK({
  serviceName: SERVICE_NAME,
  traceExporter: new OTLPTraceExporter({ url: `${SINK}/v1/traces` }),
  metricReaders: [
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: `${SINK}/v1/metrics` }),
      exportIntervalMillis: 5000,
    }),
  ],
  logRecordProcessors: [
    batchLogProcessor(new OTLPLogExporter({ url: `${SINK}/v1/logs` })),
  ],
  instrumentations: [
    getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
    }),
  ],
});
sdk.start();

const express = require('express');
const otelLogger = logs.getLogger(SERVICE_NAME);
const app = express();
registerRoutes(app, (message) => {
  process.stdout.write(
    `${JSON.stringify({ level: 'info', message, time: Date.now() })}\n`,
  );
  otelLogger.emit({ severityText: 'INFO', body: message });
});
const server = app.listen(PORT);
process.on('SIGTERM', () => {
  server.close();
  sdk.shutdown().finally(() => process.exit(0));
});
