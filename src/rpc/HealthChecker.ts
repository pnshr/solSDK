/**
 * Periodic endpoint health checks. Every `healthCheckIntervalMs`, each
 * endpoint's `getSlot` round-trip is timed and its slot compared with the
 * highest slot observed across the pool in the same cycle. Results feed the
 * LoadBalancer: health drives selection weight, and check success/failure
 * drives the circuit breaker (a health probe is a request like any other, so
 * it can open a circuit or close a HALF_OPEN one).
 */
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import { noopLogger, type Logger } from '../logger.js';
import { Metrics, getDefaultMetrics } from '../observability/Metrics.js';
import type { LoadBalancer } from './LoadBalancer.js';
import { parseRetryAfter } from './retryAfter.js';

export interface HealthCheckerOptions {
  healthCheckIntervalMs?: number;
  maxLatencyMs?: number;
  maxSlotLag?: number;
  logger?: Logger;
  metrics?: Metrics;
}

export interface EndpointSnapshot {
  endpoint: string;
  healthy: boolean;
  latencyMs: number;
  slotLag: number;
  slot: bigint | undefined;
  error: string | undefined;
}

interface ProbeResult {
  endpoint: string;
  latencyMs: number;
  slot: bigint | undefined;
  error: string | undefined;
}

export class HealthChecker {
  private readonly endpoints: readonly string[];
  private readonly getRpc: (endpoint: string) => Rpc<SolanaRpcApi>;
  private readonly loadBalancer: LoadBalancer;
  private readonly intervalMs: number;
  private readonly maxLatencyMs: number;
  private readonly maxSlotLag: number;
  private readonly logger: Logger;
  private readonly metrics: Metrics;
  private timer: NodeJS.Timeout | undefined;
  private lastSnapshots: EndpointSnapshot[] = [];

  constructor(
    endpoints: readonly string[],
    getRpc: (endpoint: string) => Rpc<SolanaRpcApi>,
    loadBalancer: LoadBalancer,
    options: HealthCheckerOptions = {},
  ) {
    this.endpoints = endpoints;
    this.getRpc = getRpc;
    this.loadBalancer = loadBalancer;
    this.intervalMs = options.healthCheckIntervalMs ?? 10_000;
    this.maxLatencyMs = options.maxLatencyMs ?? 3_000;
    this.maxSlotLag = options.maxSlotLag ?? 150;
    this.logger = options.logger ?? noopLogger;
    this.metrics = options.metrics ?? getDefaultMetrics();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runCycle();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Latest per-endpoint results; used by the diagnostics CLI. */
  getSnapshots(): EndpointSnapshot[] {
    return this.lastSnapshots;
  }

  /** Runs one full health cycle. Exposed for the CLI and for tests. */
  async runCycle(): Promise<EndpointSnapshot[]> {
    const probes = await Promise.all(this.endpoints.map((endpoint) => this.probe(endpoint)));

    let maxSlot = 0n;
    for (const probe of probes) {
      if (probe.slot !== undefined && probe.slot > maxSlot) maxSlot = probe.slot;
    }

    const snapshots: EndpointSnapshot[] = probes.map((probe) => {
      const slotLag = probe.slot === undefined ? Number.POSITIVE_INFINITY : Number(maxSlot - probe.slot);
      const healthy =
        probe.error === undefined && probe.latencyMs <= this.maxLatencyMs && slotLag <= this.maxSlotLag;
      this.loadBalancer.setHealth(probe.endpoint, {
        healthy,
        latencyMs: probe.latencyMs,
        slotLag: Number.isFinite(slotLag) ? slotLag : -1,
      });
      if (probe.error === undefined) {
        this.loadBalancer.recordSuccess(probe.endpoint);
      } else {
        this.loadBalancer.recordFailure(probe.endpoint);
      }
      return {
        endpoint: probe.endpoint,
        healthy,
        latencyMs: probe.latencyMs,
        slotLag: Number.isFinite(slotLag) ? slotLag : -1,
        slot: probe.slot,
        error: probe.error,
      };
    });

    this.lastSnapshots = snapshots;
    return snapshots;
  }

  private async probe(endpoint: string): Promise<ProbeResult> {
    const startedAt = Date.now();
    // A hung endpoint must not stall the whole cycle indefinitely. The cap is
    // 2× maxLatencyMs so genuine slow responses (e.g. 4000ms with the default
    // 3000ms threshold) are still measured precisely rather than clamped.
    const timeoutMs = this.maxLatencyMs * 2;
    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const slot = await Promise.race([
        this.getRpc(endpoint).getSlot().send(),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`health check timed out after ${timeoutMs}ms`)), timeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
      const latencyMs = Date.now() - startedAt;
      this.metrics.recordRpcRequest(endpoint, 'getSlot', 'success', latencyMs);
      return { endpoint, latencyMs, slot, error: undefined };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      this.metrics.recordRpcRequest(endpoint, 'getSlot', 'error', latencyMs);
      // If the endpoint signalled HTTP 429, honor its Retry-After so the
      // LoadBalancer de-prioritises it for exactly that long.
      const retryAfterMs = parseRetryAfter(error);
      if (retryAfterMs !== undefined) {
        this.loadBalancer.setCooldown(endpoint, Date.now() + retryAfterMs);
      }
      this.logger.warn({ endpoint, err: message, retryAfterMs }, 'health check failed');
      return { endpoint, latencyMs, slot: undefined, error: message };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }
}
