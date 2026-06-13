/**
 * Concrete secondary {@link FeeSource} backed by Helius's
 * `getPriorityFeeEstimate` RPC method. Wired into {@link FeeEstimator} as the
 * second source so that when the active RPC's `getRecentPrioritizationFees`
 * is unavailable or returns an empty window, a vendor estimate is consulted
 * before falling back to the static default.
 *
 * Transport is JSON-RPC over HTTP POST with an injectable `fetch` and a
 * `Promise.race` timeout (fake-timer friendly), mirroring JitoRouter. The
 * estimator already catches throws from a source, so a timeout or HTTP error
 * here cleanly advances the fallback chain.
 */
import type { FeeSource } from './FeeEstimator.js';
import { noopLogger, type Logger } from '../logger.js';

/** Minimal fetch surface; injectable for tests. */
export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type HeliusPriorityLevel = 'Min' | 'Low' | 'Medium' | 'High' | 'VeryHigh' | 'UnsafeMax';

export interface HeliusFeeSourceOptions {
  /** Full Helius RPC URL including the `?api-key=` query string. */
  rpcUrl: string;
  /** Priority level requested from Helius. Default `Medium`. */
  priorityLevel?: HeliusPriorityLevel;
  /** Base58 account keys the pending transaction will write to, for a tighter estimate. */
  accountKeys?: string[];
  /** Per-request timeout. Default 3000. */
  timeoutMs?: number;
  /** Test seam; defaults to Node's global fetch. */
  fetchFn?: FetchLike;
  logger?: Logger;
}

interface HeliusResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: { priorityFeeEstimate?: number };
  error?: { code: number; message: string };
}

export class HeliusFeeSource implements FeeSource {
  readonly name = 'helius';
  private readonly rpcUrl: string;
  private readonly priorityLevel: HeliusPriorityLevel;
  private readonly accountKeys: string[];
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly logger: Logger;

  constructor(options: HeliusFeeSourceOptions) {
    this.rpcUrl = options.rpcUrl;
    this.priorityLevel = options.priorityLevel ?? 'Medium';
    this.accountKeys = options.accountKeys ?? [];
    this.timeoutMs = options.timeoutMs ?? 3_000;
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
    this.logger = options.logger ?? noopLogger;
  }

  async estimate(): Promise<bigint> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 'priority-fee',
      method: 'getPriorityFeeEstimate',
      params: [{ accountKeys: this.accountKeys, options: { priorityLevel: this.priorityLevel } }],
    });

    let timeoutHandle: NodeJS.Timeout | undefined;
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await Promise.race([
        this.fetchFn(this.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`helius fee request timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    if (!response.ok) {
      throw new Error(`helius fee request returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as HeliusResponse;
    if (payload.error) {
      throw new Error(`helius fee error: ${payload.error.message}`);
    }
    const estimate = payload.result?.priorityFeeEstimate;
    if (typeof estimate !== 'number' || !Number.isFinite(estimate)) {
      throw new Error('helius returned no priorityFeeEstimate');
    }
    // Helius returns micro-lamports as a (possibly fractional) number; round up
    // so the bid is never below the recommendation.
    const microLamports = BigInt(Math.ceil(estimate));
    this.logger.debug({ microLamports: microLamports.toString(), priorityLevel: this.priorityLevel }, 'helius fee estimate');
    return microLamports;
  }
}
