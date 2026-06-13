import { describe, expect, it, vi } from 'vitest';
import { metrics as apiMetrics } from '@opentelemetry/api';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { DatadogStatsDExporter, type UdpSocketLike } from '../../../src/observability/DatadogStatsDExporter.js';
import { initObservability } from '../../../src/observability/initObservability.js';

const NEVER = 2 ** 30;

function stubSocket() {
  const datagrams: string[] = [];
  const socket: UdpSocketLike & { datagrams: string[]; closed: boolean } = {
    datagrams,
    closed: false,
    send(msg, _port, _host, callback) {
      datagrams.push(String(msg));
      callback?.(null);
    },
    close() {
      this.closed = true;
    },
  };
  return socket;
}

describe('DatadogStatsDExporter', () => {
  it('emits one UDP datagram per data point with the correct type suffix and tags', async () => {
    const socket = stubSocket();
    const exporter = new DatadogStatsDExporter({ prefix: 'sdk.', socket });
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: NEVER });
    const provider = new MeterProvider({ readers: [reader] });
    const meter = provider.getMeter('test');

    const counter = meter.createCounter('requests_total');
    counter.add(2, { endpoint: 'http://a', outcome: 'success' });
    counter.add(1, { endpoint: 'http://b', outcome: 'error' });

    const histogram = meter.createHistogram('latency_ms');
    histogram.record(10, { endpoint: 'http://a' });
    histogram.record(30, { endpoint: 'http://a' });

    meter
      .createObservableGauge('queue_depth')
      .addCallback((observable) => observable.observe(7, { worker: 'w1' }));

    await provider.forceFlush();
    // one datagram per data point: 2 counter points + 1 histogram point + 1
    // gauge point (snapshot before shutdown — its final flush re-observes the
    // gauge and would add a fifth datagram)
    const datagrams = [...socket.datagrams];
    await provider.shutdown();
    expect(datagrams).toHaveLength(4);
    expect(socket.datagrams).toContain('sdk.requests_total:2|c|#endpoint:http://a,outcome:success');
    expect(socket.datagrams).toContain('sdk.requests_total:1|c|#endpoint:http://b,outcome:error');
    // histogram point carries the per-interval average (sum/count = 20)
    expect(socket.datagrams).toContain('sdk.latency_ms:20|h|#endpoint:http://a');
    expect(socket.datagrams).toContain('sdk.queue_depth:7|g|#worker:w1');
    expect(socket.closed).toBe(true);
  });

  it('omits the tag section when a data point has no attributes', async () => {
    const socket = stubSocket();
    const exporter = new DatadogStatsDExporter({ socket });
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: NEVER });
    const provider = new MeterProvider({ readers: [reader] });
    provider.getMeter('test').createCounter('plain_total').add(5);

    await provider.forceFlush();
    await provider.shutdown();
    expect(socket.datagrams).toContain('plain_total:5|c');
  });

  it('selects delta temporality so counters report per-interval increments', async () => {
    const socket = stubSocket();
    const exporter = new DatadogStatsDExporter({ socket });
    expect(exporter.selectAggregationTemporality()).toBe(0); // AggregationTemporality.DELTA
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: NEVER });
    const provider = new MeterProvider({ readers: [reader] });
    const counter = provider.getMeter('test').createCounter('delta_total');

    counter.add(3);
    await provider.forceFlush();
    counter.add(4);
    await provider.forceFlush();
    await provider.shutdown();

    const values = socket.datagrams.filter((d) => d.startsWith('delta_total:'));
    expect(values).toEqual(['delta_total:3|c', 'delta_total:4|c']);
  });

  it('fails the export once shut down', async () => {
    const socket = stubSocket();
    const exporter = new DatadogStatsDExporter({ socket });
    await exporter.shutdown();
    const callback = vi.fn();
    exporter.export({ resource: {}, scopeMetrics: [] } as never, callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ code: 1 }));
  });

  it('still reports success when a UDP send errors (datagrams are best-effort)', async () => {
    const datagrams: string[] = [];
    const failingSocket = {
      datagrams,
      send(msg: string, _port: number, _host: string, cb?: (e: Error | null) => void) {
        datagrams.push(String(msg));
        cb?.(new Error('ENETUNREACH'));
      },
      close() {},
    };
    const exporter = new DatadogStatsDExporter({ socket: failingSocket });
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: NEVER });
    const provider = new MeterProvider({ readers: [reader] });
    provider.getMeter('test').createCounter('errs_total').add(1);

    await expect(provider.forceFlush()).resolves.toBeUndefined();
    await provider.shutdown();
    expect(datagrams).toContain('errs_total:1|c');
  });

  it('forceFlush resolves (UDP is fire-and-forget)', async () => {
    const exporter = new DatadogStatsDExporter({ socket: stubSocket() });
    await expect(exporter.forceFlush()).resolves.toBeUndefined();
  });
});

describe('initObservability', () => {
  it('wires a Datadog reader and registers the global meter provider', async () => {
    const socket = stubSocket();
    const provider = initObservability(
      { observability: { datadog: { host: '127.0.0.1', port: 8125, prefix: 'app.', exportIntervalMs: NEVER } } },
      { datadogSocket: socket },
    );
    const meter = apiMetrics.getMeter('init-test');
    meter.createCounter('init_total').add(1, { k: 'v' });
    await provider.forceFlush();
    await provider.shutdown();
    apiMetrics.disable();
    expect(socket.datagrams).toContain('app.init_total:1|c|#k:v');
  });

  it('builds an OTLP reader when configured', async () => {
    const provider = initObservability({
      observability: { otlp: { endpoint: 'http://localhost:4317', exportIntervalMs: NEVER } },
    });
    expect(provider).toBeDefined();
    await provider.shutdown();
    apiMetrics.disable();
  });

  it('creates a provider with no readers when nothing is configured', async () => {
    const provider = initObservability({ observability: {} });
    await provider.shutdown();
    apiMetrics.disable();
  });
});
