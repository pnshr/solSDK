/**
 * Dynamic priority-fee estimation with an ordered source fallback chain:
 *
 * 1. `getRecentPrioritizationFees` from the active RPC → p75 of returned fees.
 * 2. An optional second configured source.
 * 3. The static `defaultMicroLamports` when every source throws.
 *
 * Fee instructions themselves are built exclusively via
 * `@solana-program/compute-budget` (see TransactionSender).
 */
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import { noopLogger, type Logger } from '../logger.js';
import { Metrics, getDefaultMetrics } from '../observability/Metrics.js';

export interface FeeEstimate {
  microLamports: bigint;
  computeUnitLimit: number;
  /** Which source produced the estimate: `rpc-p75`, the secondary source's name, or `static-default`. */
  source: string;
}

/** A pluggable secondary fee source (e.g. a paid fee API). */
export interface FeeSource {
  name: string;
  estimate(): Promise<bigint>;
}

export interface FeeEstimatorOptions {
  pool: { getConnection(opts?: { timeoutMs?: number }): Promise<Rpc<SolanaRpcApi>> };
  defaultMicroLamports: bigint;
  /** Optional second source consulted when the RPC source fails. */
  secondarySource?: FeeSource;
  /** Compute unit limit attached to estimates. Default 200000. */
  computeUnitLimit?: number;
  logger?: Logger;
  metrics?: Metrics;
}

export const RPC_SOURCE = 'rpc-p75';
export const STATIC_SOURCE = 'static-default';

/**
 * Nearest-rank p75: the value at index `ceil(0.75 * n) - 1` of the ascending
 * sort. For [100, 200, 300, 400] that is 300.
 */
export function p75(values: readonly bigint[]): bigint {
  if (values.length === 0) throw new Error('p75 of empty list');
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[Math.ceil(0.75 * sorted.length) - 1];
}

export class FeeEstimator {
  private readonly pool: FeeEstimatorOptions['pool'];
  private readonly defaultMicroLamports: bigint;
  private readonly secondarySource: FeeSource | undefined;
  private readonly computeUnitLimit: number;
  private readonly logger: Logger;
  private readonly metrics: Metrics;

  constructor(options: FeeEstimatorOptions) {
    this.pool = options.pool;
    this.defaultMicroLamports = options.defaultMicroLamports;
    this.secondarySource = options.secondarySource;
    this.computeUnitLimit = options.computeUnitLimit ?? 200_000;
    this.logger = options.logger ?? noopLogger;
    this.metrics = options.metrics ?? getDefaultMetrics();
  }

  async estimate(): Promise<FeeEstimate> {
    let estimate: FeeEstimate;
    try {
      estimate = await this.estimateFromRpc();
    } catch (rpcError) {
      this.logger.warn({ err: (rpcError as Error).message }, 'rpc fee source failed');
      if (this.secondarySource) {
        try {
          const microLamports = await this.secondarySource.estimate();
          estimate = this.build(microLamports, this.secondarySource.name);
        } catch (secondaryError) {
          this.logger.warn({ err: (secondaryError as Error).message }, 'secondary fee source failed');
          estimate = this.build(this.defaultMicroLamports, STATIC_SOURCE);
        }
      } else {
        estimate = this.build(this.defaultMicroLamports, STATIC_SOURCE);
      }
    }
    this.metrics.priorityFeeMicrolamports.record(Number(estimate.microLamports), { source: estimate.source });
    return estimate;
  }

  private async estimateFromRpc(): Promise<FeeEstimate> {
    const rpc = await this.pool.getConnection();
    const fees = await rpc.getRecentPrioritizationFees().send();
    const values = fees.map((fee) => BigInt(fee.prioritizationFee));
    if (values.length === 0) {
      // An empty window carries no signal; treat it as a source failure so
      // the chain falls through instead of recommending a zero fee.
      throw new Error('getRecentPrioritizationFees returned no samples');
    }
    return this.build(p75(values), RPC_SOURCE);
  }

  private build(microLamports: bigint, source: string): FeeEstimate {
    return { microLamports, computeUnitLimit: this.computeUnitLimit, source };
  }
}
