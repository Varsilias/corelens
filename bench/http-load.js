#!/usr/bin/env node
// HTTP load benchmark: the same Express service with no telemetry, with a standard
// OpenTelemetry SDK setup, and with Corelens. Each variant runs as its own process
// under autocannon load and exports to a local OTLP/HTTP sink that counts what arrives.
//
// Optional dependencies (not in package.json):
//   npm i --no-save autocannon @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node \
//     @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http \
//     @opentelemetry/exporter-logs-otlp-http @opentelemetry/sdk-metrics @opentelemetry/sdk-logs \
//     @opentelemetry/api
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { resolveOptional, resultPath } = require('./lib/runner');

const RUNS = Number(process.env.BENCH_RUNS ?? 3);
const DURATION = Number(process.env.BENCH_DURATION ?? 20);
const CONNECTIONS = Number(process.env.BENCH_CONNECTIONS ?? 50);
const USERS = 1000;
const PORT = 3100;
const SINK_PORT = 4318;
const OTEL_PACKAGES = [
  '@opentelemetry/sdk-node',
  '@opentelemetry/auto-instrumentations-node',
  '@opentelemetry/exporter-trace-otlp-http',
  '@opentelemetry/exporter-metrics-otlp-http',
  '@opentelemetry/exporter-logs-otlp-http',
  '@opentelemetry/sdk-metrics',
  '@opentelemetry/sdk-logs',
  '@opentelemetry/api',
];
const VARIANTS = [
  { key: 'bare', label: 'No telemetry', requires: ['express'] },
  {
    key: 'otel-sdk',
    label: 'OpenTelemetry SDK',
    requires: ['express', ...OTEL_PACKAGES],
  },
  { key: 'corelens', label: 'Corelens', requires: ['express'] },
];
// Metric names that carry one series per HTTP route/label set in each variant.
const REQUEST_METRICS = new Set([
  'http_requests_total',
  'http.server.duration',
  'http.server.request.duration',
]);

const canResolve = (name) => {
  try {
    require.resolve(name);
    return true;
  } catch {
    return false;
  }
};

// ---------- OTLP/JSON sink ----------
let sink;
const resetSink = () => {
  sink = { bytes: 0, logRecords: 0, spans: 0, series: new Set() };
};
resetSink();

const sinkServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const buf = Buffer.concat(chunks);
    sink.bytes += buf.length;
    try {
      const body = JSON.parse(buf.toString('utf8'));
      for (const rl of body.resourceLogs ?? [])
        for (const sl of rl.scopeLogs ?? [])
          sink.logRecords += (sl.logRecords ?? []).length;
      for (const rs of body.resourceSpans ?? [])
        for (const ss of rs.scopeSpans ?? [])
          sink.spans += (ss.spans ?? []).length;
      for (const rm of body.resourceMetrics ?? [])
        for (const sm of rm.scopeMetrics ?? [])
          for (const m of sm.metrics ?? []) {
            if (!REQUEST_METRICS.has(m.name)) continue;
            const points =
              (m.sum ?? m.histogram ?? m.gauge ?? {}).dataPoints ?? [];
            for (const dp of points) {
              const attrs = (dp.attributes ?? [])
                .map((a) => `${a.key}=${JSON.stringify(a.value)}`)
                .sort()
                .join(',');
              sink.series.add(`${m.name}{${attrs}}`);
            }
          }
    } catch {
      // Non-JSON payloads are counted in bytes only.
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
});

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function processStats(pid) {
  try {
    const [time, rss] = execFileSync('ps', [
      '-o',
      'time=,rss=',
      '-p',
      String(pid),
    ])
      .toString()
      .trim()
      .split(/\s+/);
    const cpuSec = time
      .split(':')
      .map(Number)
      .reduce((acc, v) => acc * 60 + v, 0);
    return { cpuSec, rssMb: Number(rss) / 1024 };
  } catch {
    return undefined;
  }
}

function healthy() {
  return new Promise((resolve) => {
    http
      .get(`http://127.0.0.1:${PORT}/health`, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      })
      .on('error', () => resolve(false));
  });
}

function load(autocannon, duration) {
  return new Promise((resolve, reject) => {
    autocannon(
      {
        url: `http://127.0.0.1:${PORT}`,
        connections: CONNECTIONS,
        duration,
        requests: [
          {
            method: 'GET',
            setupRequest: (req) => ({
              ...req,
              path: `/users/${1 + Math.floor(Math.random() * USERS)}`,
            }),
          },
        ],
      },
      (err, result) => (err ? reject(err) : resolve(result)),
    );
  });
}

async function runOnce(autocannon, variant) {
  resetSink();
  const started = performance.now();
  const child = spawn(
    process.execPath,
    [path.join(__dirname, 'http-load', `${variant.key}.js`)],
    {
      env: {
        ...process.env,
        PORT: String(PORT),
        SINK: `http://127.0.0.1:${SINK_PORT}`,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  const exited = new Promise((r) => child.on('exit', r));

  while (!(await healthy())) {
    if (child.exitCode !== null || performance.now() - started > 20_000) {
      throw new Error(`${variant.key} failed to start:\n${stderr}`);
    }
    await sleep(20);
  }
  const startupMs = performance.now() - started;

  await load(autocannon, 5); // warm-up
  await sleep(1500);
  resetSink();

  const before = processStats(child.pid);
  const wallStart = performance.now();
  let peakRssMb = 0;
  const sampler = setInterval(() => {
    const s = processStats(child.pid);
    if (s) peakRssMb = Math.max(peakRssMb, s.rssMb);
  }, 500);
  const result = await load(autocannon, DURATION);
  const wallSec = (performance.now() - wallStart) / 1000;
  const after = processStats(child.pid);
  clearInterval(sampler);

  child.kill('SIGTERM');
  const killTimer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await exited;
  clearTimeout(killTimer);
  await sleep(500); // let the final flush land

  const requests = result.requests.total;
  return {
    reqPerSec: result.requests.average,
    p50: result.latency.p50,
    p99: result.latency.p99,
    errors: result.errors + result.non2xx,
    cpuCores: before && after ? (after.cpuSec - before.cpuSec) / wallSec : 0,
    peakRssMb,
    startupMs,
    logsDeliveredPct: (100 * sink.logRecords) / requests,
    spansPerRequest: sink.spans / requests,
    requestSeries: sink.series.size,
    exportKbPerRequest: sink.bytes / 1024 / requests,
  };
}

function report(meta, rows) {
  const fmt = (n, d = 0) =>
    n === undefined
      ? '-'
      : n.toLocaleString('en-US', { maximumFractionDigits: d });
  const lines = [
    '# Corelens HTTP Load Benchmark',
    '',
    'The same Express service with no telemetry, with a standard OpenTelemetry Node.js SDK setup (NodeSDK + auto-instrumentations, default batching), and with Corelens. Each variant runs in its own process under autocannon load and exports logs, metrics and traces over OTLP/HTTP to a local sink that counts what arrives. Values are medians across runs.',
    '',
    '## Run Metadata',
    '',
    `- Generated: ${meta.generated}`,
    `- Node.js: ${process.version}`,
    `- Platform: ${os.platform()} ${os.release()} ${os.arch()}`,
    `- CPU: ${os.cpus()[0]?.model ?? 'unknown'}`,
    `- Logical cores: ${os.cpus().length}`,
    `- Runs per variant: ${RUNS}, ${DURATION}s each after a 5s warm-up`,
    `- Connections: ${CONNECTIONS}, requests spread across ${USERS} user IDs`,
    '',
    '## Results',
    '',
    '| Variant | Status | req/s | p50 ms | p99 ms | CPU cores | Peak RSS MB | Startup ms | Logs delivered | Spans/request | Request-metric series | Export KB/request |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const r of rows) {
    if (r.status !== 'ok') {
      lines.push(
        `| ${r.label} | skipped: ${r.reason} | - | - | - | - | - | - | - | - | - | - |`,
      );
      continue;
    }
    const m = r.median;
    lines.push(
      `| ${r.label} | ok | ${fmt(m.reqPerSec)} | ${fmt(m.p50)} | ${fmt(m.p99)} | ${fmt(m.cpuCores, 2)} | ${fmt(m.peakRssMb)} | ${fmt(m.startupMs)} | ${fmt(m.logsDeliveredPct, 2)}% | ${fmt(m.spansPerRequest, 2)} | ${fmt(m.requestSeries)} | ${fmt(m.exportKbPerRequest, 2)} |`,
    );
  }
  lines.push(
    '',
    '## Reading These Numbers',
    '',
    '- The route does almost no work, so instrumentation is a far larger share of each request than in a real service. Compare variants relative to each other, not to production.',
    '- Logs delivered counts log records that reached the sink per request; values slightly above 100% include startup logs.',
    '- Request-metric series counts distinct label sets on the HTTP request metric. With 1,000 user IDs, a variant that labels by raw URL would show about 1,000; route templates keep it near the number of routes.',
    '- CPU is measured from the process CPU time over the load window, so one fully busy event loop plus GC shows as slightly above 1 core.',
    '',
  );
  return lines.join('\n');
}

(async () => {
  const autocannon = resolveOptional('autocannon');
  if (!autocannon) {
    console.error(
      'Install autocannon to run this benchmark: npm i --no-save autocannon',
    );
    process.exit(1);
  }
  await new Promise((r) => sinkServer.listen(SINK_PORT, '127.0.0.1', r));

  const rows = VARIANTS.map((v) => {
    const missing = v.requires.filter((name) => !canResolve(name));
    return missing.length
      ? {
          ...v,
          status: 'skipped',
          reason: `install ${missing.join(', ')}`,
          runs: [],
        }
      : { ...v, status: 'ok', runs: [] };
  });

  for (let i = 0; i < RUNS; i++) {
    for (const row of rows.filter((r) => r.status === 'ok')) {
      const r = await runOnce(autocannon, row);
      row.runs.push(r);
      console.log(
        `[${row.key} ${i + 1}/${RUNS}] ${Math.round(r.reqPerSec)} req/s, p99 ${r.p99} ms, ` +
          `logs ${r.logsDeliveredPct.toFixed(1)}%, series ${r.requestSeries}`,
      );
      await sleep(2000);
    }
  }

  for (const row of rows.filter((r) => r.status === 'ok')) {
    row.median = Object.fromEntries(
      Object.keys(row.runs[0]).map((k) => [
        k,
        median(row.runs.map((r) => r[k])),
      ]),
    );
  }

  const outputFile = resultPath('BENCHMARK_HTTP_LOAD_RESULTS.md');
  fs.writeFileSync(
    outputFile,
    report({ generated: new Date().toISOString() }, rows),
  );
  console.log(`\nWrote ${path.relative(process.cwd(), outputFile)}`);
  sinkServer.close();
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
