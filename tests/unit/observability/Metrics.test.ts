import { describe, expect, it } from 'vitest';
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from '@opentelemetry/sdk-metrics';
import { Metrics } from '../../../src/observability/Metrics.js';

const NEVER = 2 ** 30;

function setup() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: NEVER });
  const provider = new MeterProvider({ readers: [reader] });
  const metrics = new Metrics(provider.getMeter('test'));
  const collect = async (): Promise<Map<string, MetricData>> => {
    await provider.forceFlush();
    const byName = new Map<string, MetricData>();
    const batches = exporter.getMetrics();
    const latest = batches[batches.length - 1];
    for (const scope of latest.scopeMetrics) {
      for (const metric of scope.metrics) byName.set(metric.descriptor.name, metric);
    }
    return byName;
  };
  return { provider, metrics, collect };
}

describe('Metrics', () => {
  it('defines all six instruments and they record without throwing', async () => {
    const { provider, metrics, collect } = setup();
    metrics.rpcRequestTotal.add(1, { endpoint: 'http://a', method: 'getSlot', outcome: 'success' });
    metrics.rpcLatencyMs.record(42, { endpoint: 'http://a', method: 'getSlot' });
    metrics.circuitStateChangesTotal.add(1, { endpoint: 'http://a', to_state: 'OPEN' });
    metrics.txSubmittedTotal.add(1, { route: 'jito', outcome: 'success' });
    metrics.txRetriesTotal.add(1, { reason: 'Error' });
    metrics.priorityFeeMicrolamports.record(1234, { source: 'rpc-p75' });

    const byName = await collect();
    expect([...byName.keys()].sort()).toEqual([
      'circuit_state_changes_total',
      'priority_fee_microlamports',
      'rpc_latency_ms',
      'rpc_request_total',
      'tx_retries_total',
      'tx_submitted_total',
    ]);
    expect(byName.get('rpc_request_total')!.dataPointType).toBe(DataPointType.SUM);
    expect(byName.get('rpc_latency_ms')!.dataPointType).toBe(DataPointType.HISTOGRAM);
    await provider.shutdown();
  });

  it('passes labels through to the data points', async () => {
    const { provider, metrics, collect } = setup();
    metrics.rpcRequestTotal.add(2, { endpoint: 'http://a', method: 'getSlot', outcome: 'success' });
    metrics.rpcRequestTotal.add(1, { endpoint: 'http://b', method: 'getSlot', outcome: 'error' });
    metrics.priorityFeeMicrolamports.record(500, { source: 'static-default' });

    const byName = await collect();
    const requests = byName.get('rpc_request_total')!;
    expect(requests.dataPoints).toHaveLength(2);
    const pointA = requests.dataPoints.find((dp) => dp.attributes.endpoint === 'http://a')!;
    expect(pointA.attributes).toEqual({ endpoint: 'http://a', method: 'getSlot', outcome: 'success' });
    expect(pointA.value).toBe(2);

    const fee = byName.get('priority_fee_microlamports')!;
    expect(fee.dataPoints[0].attributes).toEqual({ source: 'static-default' });
    await provider.shutdown();
  });

  it('recordRpcRequest increments the counter and records latency', async () => {
    const { provider, metrics, collect } = setup();
    metrics.recordRpcRequest('http://a', 'getSlot', 'success', 55);
    metrics.recordRpcRequest('http://a', 'getSlot', 'error');

    const byName = await collect();
    const total = byName
      .get('rpc_request_total')!
      .dataPoints.reduce((sum, dp) => sum + (dp.value as number), 0);
    expect(total).toBe(2);
    const latency = byName.get('rpc_latency_ms')!.dataPoints[0].value as { count: number; sum: number };
    expect(latency.count).toBe(1);
    expect(latency.sum).toBe(55);
    await provider.shutdown();
  });
});
