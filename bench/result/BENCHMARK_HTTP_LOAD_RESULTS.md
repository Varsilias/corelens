# Corelens HTTP Load Benchmark

The same Express service with no telemetry, with a standard OpenTelemetry Node.js SDK setup (NodeSDK + auto-instrumentations, default batching), and with Corelens. Each variant runs in its own process under autocannon load and exports logs, metrics and traces over OTLP/HTTP to a local sink that counts what arrives. Values are medians across runs.

## Run Metadata

- Generated: 2026-12-17T18:05:27.748Z
- Node.js: v22.22.0
- Platform: darwin 25.2.0 arm64
- CPU: Apple M4
- Logical cores: 10
- Runs per variant: 3, 20s each after a 5s warm-up
- Connections: 50, requests spread across 1000 user IDs

## Results

| Variant | Status | req/s | p50 ms | p99 ms | CPU cores | Peak RSS MB | Startup ms | Logs delivered | Spans/request | Request-metric series | Export KB/request |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| No telemetry | ok | 22,014 | 2 | 4 | 1.12 | 121 | 114 | 0% | 0 | 0 | 0 |
| OpenTelemetry SDK | ok | 13,210 | 3 | 8 | 1.19 | 196 | 396 | 100.02% | 4 | 2 | 2.57 |
| Corelens | ok | 16,666 | 2 | 5 | 1.15 | 154 | 112 | 100.11% | 1 | 2 | 0.83 |

## Reading These Numbers

- The route does almost no work, so instrumentation is a far larger share of each request than in a real service. Compare variants relative to each other, not to production.
- Logs delivered counts log records that reached the sink per request; values slightly above 100% include startup logs.
- Request-metric series counts distinct label sets on the HTTP request metric. With 1,000 user IDs, a variant that labels by raw URL would show about 1,000; route templates keep it near the number of routes.
- CPU is measured from the process CPU time over the load window, so one fully busy event loop plus GC shows as slightly above 1 core.
