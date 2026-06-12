/**
 * Provider-agnostic metric registry. This module uses ONLY the
 * `@opentelemetry/api` metrics interface; whatever MeterProvider the host
 * application (or `initObservability`) registered globally receives the
 * measurements. The OTel instruments are the single source of truth — the SDK
 * keeps no parallel in-memory snapshots.
 */
import { metrics, type Attributes, type Counter, type Histogram, type Meter } from '@opentelemetry/api';

export const METER_NAME = 'solana-resilience-sdk';

export class Metrics {
  /** Counter — labels: endpoint, method, outcome. */
  readonly rpcRequestTotal: Counter;
  /** Histogram (ms) — labels: endpoint, method. */
  readonly rpcLatencyMs: Histogram;
  /** Counter — labels: endpoint, to_state. */
  readonly circuitStateChangesTotal: Counter;
  /** Counter — labels: route=rpc|jito, outcome. */
  readonly txSubmittedTotal: Counter;
  /** Counter — labels: reason. */
  readonly txRetriesTotal: Counter;
  /** Histogram — labels: source. */
  readonly priorityFeeMicrolamports: Histogram;

  constructor(meter: Meter = metrics.getMeter(METER_NAME)) {
    this.rpcRequestTotal = meter.createCounter('rpc_request_total', {
      description: 'Total RPC requests by endpoint, method and outcome',
    });
    this.rpcLatencyMs = meter.createHistogram('rpc_latency_ms', {
      description: 'RPC round-trip latency in milliseconds',
      unit: 'ms',
    });
    this.circuitStateChangesTotal = meter.createCounter('circuit_state_changes_total', {
      description: 'Circuit breaker state transitions by endpoint and target state',
    });
    this.txSubmittedTotal = meter.createCounter('tx_submitted_total', {
      description: 'Transactions submitted by route (rpc|jito) and outcome',
    });
    this.txRetriesTotal = meter.createCounter('tx_retries_total', {
      description: 'Transaction submission retries by reason',
    });
    this.priorityFeeMicrolamports = meter.createHistogram('priority_fee_microlamports', {
      description: 'Estimated priority fee in micro-lamports by source',
    });
  }

  recordRpcRequest(endpoint: string, method: string, outcome: 'success' | 'error', latencyMs?: number): void {
    const attrs: Attributes = { endpoint, method, outcome };
    this.rpcRequestTotal.add(1, attrs);
    if (latencyMs !== undefined) {
      this.rpcLatencyMs.record(latencyMs, { endpoint, method });
    }
  }
}

let defaultMetrics: Metrics | undefined;

/**
 * Shared default registry, created lazily so the global MeterProvider can be
 * registered first (instruments created before registration would bind to the
 * no-op meter).
 */
export function getDefaultMetrics(): Metrics {
  defaultMetrics ??= new Metrics();
  return defaultMetrics;
}
