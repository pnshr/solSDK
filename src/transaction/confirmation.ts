/**
 * Confirmation + rebroadcast loop. After a transaction is submitted, landing
 * is not guaranteed: the leader may drop it, or its blockhash may expire
 * before inclusion. This loop polls signature status to the requested
 * commitment, periodically rebroadcasts the *same* signed bytes (rebroadcast
 * never re-signs — the wire bytes are immutable), and gives up deterministically
 * when the blockhash expires (`getBlockHeight` passes `lastValidBlockHeight`)
 * or the hard timeout elapses.
 *
 * Kept separate from TransactionSender so it can be unit-tested in isolation
 * and reused for fire-and-forget signatures.
 */
import { BlockhashExpiredError, ConfirmationTimeoutError } from '../errors.js';
import { noopLogger, type Logger } from '../logger.js';
import { Metrics, getDefaultMetrics } from '../observability/Metrics.js';
import type { RpcPool } from '../rpc/RpcPool.js';

export type Commitment = 'processed' | 'confirmed' | 'finalized';

const COMMITMENT_RANK: Record<Commitment, number> = { processed: 1, confirmed: 2, finalized: 3 };

export interface ConfirmationOptions {
  /** Turn the confirmation loop on. When false/absent, `send` returns at submit time. */
  enabled?: boolean;
  /** Target commitment. Default `confirmed`. */
  commitment?: Commitment;
  /** Status poll cadence. Default 2000. */
  pollIntervalMs?: number;
  /** Rebroadcast cadence; 0 disables rebroadcast. Default 4000. */
  rebroadcastIntervalMs?: number;
  /** Hard cap regardless of blockhash validity. Default 60000. */
  timeoutMs?: number;
}

export interface ConfirmationResult {
  confirmed: boolean;
  confirmationStatus: Commitment;
  slot?: bigint;
}

export interface ConfirmTransactionParams {
  pool: RpcPool;
  signature: string;
  /** base64 wire transaction, rebroadcast verbatim. */
  wireBase64: string;
  /** From `getLatestBlockhash`; the loop fails once block height exceeds it. */
  lastValidBlockHeight: bigint;
  options?: ConfirmationOptions;
  logger?: Logger;
  metrics?: Metrics;
  /** Test seam; defaults to Date.now. */
  now?: () => number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function confirmTransaction(params: ConfirmTransactionParams): Promise<ConfirmationResult> {
  const { pool, signature, wireBase64, lastValidBlockHeight } = params;
  const opts = params.options ?? {};
  const commitment = opts.commitment ?? 'confirmed';
  const pollIntervalMs = opts.pollIntervalMs ?? 2_000;
  const rebroadcastIntervalMs = opts.rebroadcastIntervalMs ?? 4_000;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const logger = params.logger ?? noopLogger;
  const metrics = params.metrics ?? getDefaultMetrics();
  const now = params.now ?? Date.now;

  const target = COMMITMENT_RANK[commitment];
  const startedAt = now();
  let nextRebroadcastAt = startedAt + rebroadcastIntervalMs;

  for (;;) {
    // 1. Has it reached the requested commitment?
    const statusRpc = await pool.getConnection();
    // signature is a plain string in the public API; cast to the branded
    // Signature the method expects, derived from the method itself.
    const sig = signature as Parameters<typeof statusRpc.getSignatureStatuses>[0][number];
    const { value } = await statusRpc.getSignatureStatuses([sig], { searchTransactionHistory: false }).send();
    const status = value[0];
    if (status) {
      const reached = (status.confirmationStatus ?? 'processed') as Commitment;
      if (status.err != null) {
        // The transaction landed but the runtime rejected it. Rebroadcasting
        // cannot change that — report honestly rather than spin to timeout.
        logger.warn({ signature, err: status.err }, 'transaction landed with an on-chain error');
        return { confirmed: false, confirmationStatus: reached, slot: status.slot };
      }
      if (COMMITMENT_RANK[reached] >= target) {
        return { confirmed: true, confirmationStatus: reached, slot: status.slot };
      }
    }

    // 2. Has the blockhash expired? Once it has, the transaction can never land.
    const blockHeightRpc = await pool.getConnection();
    const blockHeight = await blockHeightRpc.getBlockHeight().send();
    if (blockHeight > lastValidBlockHeight) {
      throw new BlockhashExpiredError(`blockhash expired before ${signature} confirmed`, {
        signature,
        blockHeight: blockHeight.toString(),
        lastValidBlockHeight: lastValidBlockHeight.toString(),
      });
    }

    // 3. Hard timeout (independent of blockhash validity).
    if (now() - startedAt >= timeoutMs) {
      throw new ConfirmationTimeoutError(`${signature} not ${commitment} within ${timeoutMs}ms`, {
        signature,
        timeoutMs,
        commitment,
      });
    }

    // 4. Rebroadcast the same signed bytes on cadence (best-effort).
    if (rebroadcastIntervalMs > 0 && now() >= nextRebroadcastAt) {
      try {
        const rebroadcastRpc = await pool.getConnection();
        // wireBase64 is a plain string in the public API; cast to the branded
        // type the method expects, derived from the method itself (no extra
        // Kit import).
        const wire = wireBase64 as Parameters<typeof rebroadcastRpc.sendTransaction>[0];
        await rebroadcastRpc.sendTransaction(wire, { encoding: 'base64' }).send();
        metrics.txRetriesTotal.add(1, { reason: 'rebroadcast' });
      } catch (error) {
        logger.warn({ signature, err: error instanceof Error ? error.message : String(error) }, 'rebroadcast failed');
      }
      nextRebroadcastAt = now() + rebroadcastIntervalMs;
    }

    await sleep(pollIntervalMs);
  }
}
