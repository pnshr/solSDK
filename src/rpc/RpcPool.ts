/**
 * Multi-endpoint RPC pool. Each endpoint has a Kit `Rpc` client and a circuit
 * breaker owned by the LoadBalancer. Selection:
 *
 * 1. Any CLOSED circuit → weighted round-robin pick (no real awaiting).
 * 2. No CLOSED but a HALF_OPEN circuit → return it; the caller's next request
 *    is the probe that decides whether the circuit closes or re-opens.
 * 3. Everything OPEN → wait (event-driven, never polling) for the first
 *    breaker transition out of OPEN, bounded by `timeoutMs`.
 */
import { createSolanaRpc, type Rpc, type SolanaRpcApi } from '@solana/kit';
import type { Config } from '../config.js';
import { NoHealthyRpcEndpointError } from '../errors.js';
import { noopLogger, type Logger } from '../logger.js';
import { Metrics, getDefaultMetrics } from '../observability/Metrics.js';
import { HealthChecker } from './HealthChecker.js';
import { LoadBalancer, type CircuitTransition } from './LoadBalancer.js';

export interface RpcPoolOptions {
  /** Test seam; defaults to Kit's `createSolanaRpc`. */
  rpcFactory?: (endpoint: string) => Rpc<SolanaRpcApi>;
  logger?: Logger;
  metrics?: Metrics;
}

export interface GetConnectionOptions {
  /** How long to wait when every circuit is OPEN. Default 5000. */
  timeoutMs?: number;
}

type PoolConfig = Pick<
  Config,
  'endpoints' | 'healthCheckIntervalMs' | 'maxLatencyMs' | 'maxSlotLag' | 'circuitBreakerThreshold' | 'circuitBreakerResetMs'
>;

export class RpcPool {
  readonly endpoints: readonly string[];
  readonly loadBalancer: LoadBalancer;
  readonly healthChecker: HealthChecker;

  private readonly rpcs = new Map<string, Rpc<SolanaRpcApi>>();
  private readonly endpointByRpc = new WeakMap<object, string>();
  private readonly logger: Logger;
  private readonly metrics: Metrics;

  constructor(config: PoolConfig, options: RpcPoolOptions = {}) {
    this.endpoints = [...config.endpoints];
    this.logger = options.logger ?? noopLogger;
    this.metrics = options.metrics ?? getDefaultMetrics();
    const rpcFactory = options.rpcFactory ?? ((endpoint: string) => createSolanaRpc(endpoint));

    this.loadBalancer = new LoadBalancer(this.endpoints, {
      circuitBreakerThreshold: config.circuitBreakerThreshold,
      circuitBreakerResetMs: config.circuitBreakerResetMs,
      logger: this.logger,
      metrics: this.metrics,
    });

    for (const endpoint of this.endpoints) {
      const rpc = rpcFactory(endpoint);
      this.rpcs.set(endpoint, rpc);
      this.endpointByRpc.set(rpc as object, endpoint);
    }

    this.healthChecker = new HealthChecker(this.endpoints, (endpoint) => this.rpcFor(endpoint), this.loadBalancer, {
      healthCheckIntervalMs: config.healthCheckIntervalMs,
      maxLatencyMs: config.maxLatencyMs,
      maxSlotLag: config.maxSlotLag,
      logger: this.logger,
      metrics: this.metrics,
    });
  }

  /** Starts periodic health checks. */
  start(): void {
    this.healthChecker.start();
  }

  /** Stops health checks and clears breaker reset timers. */
  stop(): void {
    this.healthChecker.stop();
    this.loadBalancer.dispose();
  }

  rpcFor(endpoint: string): Rpc<SolanaRpcApi> {
    const rpc = this.rpcs.get(endpoint);
    if (!rpc) throw new Error(`unknown endpoint: ${endpoint}`);
    return rpc;
  }

  /** Reverse lookup so callers can attribute breaker feedback to an endpoint. */
  endpointFor(rpc: Rpc<SolanaRpcApi>): string | undefined {
    return this.endpointByRpc.get(rpc as object);
  }

  /** Reports a successful request on a connection obtained from this pool. */
  recordSuccess(rpc: Rpc<SolanaRpcApi>): void {
    const endpoint = this.endpointFor(rpc);
    if (endpoint) this.loadBalancer.recordSuccess(endpoint);
  }

  /** Reports a failed request on a connection obtained from this pool. */
  recordFailure(rpc: Rpc<SolanaRpcApi>): void {
    const endpoint = this.endpointFor(rpc);
    if (endpoint) this.loadBalancer.recordFailure(endpoint);
  }

  async getConnection(opts: GetConnectionOptions = {}): Promise<Rpc<SolanaRpcApi>> {
    // Step 1: weighted round-robin over CLOSED circuits. This path awaits
    // nothing except the already-resolved promise of this async function.
    const closed = this.loadBalancer.selectEndpoint();
    if (closed) return this.rpcFor(closed);

    // Step 2: a HALF_OPEN endpoint absorbs the next request as its probe.
    const halfOpen = this.loadBalancer.selectHalfOpen();
    if (halfOpen) return this.rpcFor(halfOpen);

    // Step 3: every circuit is OPEN. Wait for the first breaker transition
    // out of OPEN (driven by circuitBreakerResetMs timers), bounded by
    // timeoutMs. Event-driven: resolved by the breaker's transition emitter,
    // never a polling loop.
    const timeoutMs = opts.timeoutMs ?? 5_000;
    return await new Promise<Rpc<SolanaRpcApi>>((resolve, reject) => {
      const onTransition = (transition: CircuitTransition) => {
        if (transition.to === 'HALF_OPEN' || transition.to === 'CLOSED') {
          cleanup();
          resolve(this.rpcFor(transition.endpoint));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new NoHealthyRpcEndpointError(`no healthy RPC endpoint became available within ${timeoutMs}ms`, {
            timeoutMs,
            circuitStates: this.loadBalancer.getStates(),
          }),
        );
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.loadBalancer.emitter.off('transition', onTransition);
      };
      this.loadBalancer.emitter.on('transition', onTransition);
    });
  }
}
