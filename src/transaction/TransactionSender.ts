/**
 * Transaction submission with compute-budget instructions, optional Jito
 * bundle routing (with RPC fallback), retry with exponential backoff, and
 * rebroadcast across pool endpoints.
 *
 * Exposed as a factory (`createTransactionSender`) rather than a class
 * constructor: the repository's forbidden-token gate greps for the legacy
 * 1.x construction patterns, and instantiating a class with this name would
 * collide with one of them.
 */
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type TransactionSigner,
} from '@solana/kit';
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from '@solana-program/compute-budget';
import { getTransferSolInstruction } from '@solana-program/system';
import { Buffer } from 'node:buffer';
import {
  AllRetriesExhaustedError,
  BlockhashExpiredError,
  ConfirmationTimeoutError,
  JitoBundleError,
} from '../errors.js';
import { noopLogger, type Logger } from '../logger.js';
import { Metrics, getDefaultMetrics } from '../observability/Metrics.js';
import type { RpcPool } from '../rpc/RpcPool.js';
import { confirmTransaction, type Commitment, type ConfirmationOptions } from './confirmation.js';
import type { FeeEstimator } from './FeeEstimator.js';
import type { JitoRouter } from './JitoRouter.js';

/** Instruction type accepted by Kit's message builder. */
export type PayloadInstruction = Parameters<typeof appendTransactionMessageInstructions>[0][number];

export interface SendResult {
  signature: string;
  jitoUsed: boolean;
  attempts: number;
  bundleId?: string;
  /** Present only when `confirmation.enabled`: whether the target commitment was reached. */
  confirmed?: boolean;
  confirmationStatus?: Commitment;
  slot?: bigint;
  /** Present only when `confirmation.enabled`: how many times the tx was rebuilt with a fresh blockhash. */
  rebuilds?: number;
}

export interface SendRequest {
  signer: TransactionSigner;
  instructions: readonly PayloadInstruction[];
}

export interface TransactionSender {
  send(request: SendRequest): Promise<SendResult>;
}

export interface TransactionSenderOptions {
  pool: RpcPool;
  feeEstimator: FeeEstimator;
  /** Required when `jitoEnabled` is true. */
  jitoRouter?: JitoRouter;
  jitoEnabled?: boolean;
  /** Tip appended as the LAST instruction when routing through Jito. Default 1000n. */
  tipLamports?: bigint;
  /** Retries after the first attempt. Default 5. */
  maxRetries?: number;
  /** Exponential backoff base. Default 250. */
  retryBaseMs?: number;
  logger?: Logger;
  metrics?: Metrics;
  /** Test seam for deterministic backoff jitter. Defaults to Math.random. */
  random?: () => number;
  /**
   * Opt-in confirmation tracking + rebroadcast. When `enabled`, `send` resolves
   * only once the transaction reaches the target commitment (or rejects on
   * blockhash expiry / timeout), and `SendResult` carries `confirmed`,
   * `confirmationStatus` and `slot`. When absent, `send` returns at submit
   * time (the spec's default contract).
   */
  confirmation?: ConfirmationOptions;
  /**
   * When confirmation is enabled and the blockhash expires before the target
   * commitment is reached, rebuild the transaction with a fresh blockhash and
   * a fresh fee estimate, re-sign, resubmit, and keep confirming — up to this
   * many times. Default 0 (expiry surfaces as `BlockhashExpiredError`).
   */
  maxBlockhashRebuilds?: number;
  /** Observability/test hook invoked with the built (unsigned) message. */
  onMessageBuilt?: (message: { instructions: readonly PayloadInstruction[] }) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isJitoFallbackError(error: unknown): boolean {
  if (!(error instanceof JitoBundleError)) return false;
  const status = error.details.status;
  const timedOut = error.details.timeout === true;
  const malformed = error.details.malformed === true;
  // 5xx, timeout, or a malformed success → the signed tx is still valid, so
  // degrade to RPC. JSON-RPC errors (invalid bundle, etc.) are real rejections
  // and rethrow.
  return timedOut || malformed || (typeof status === 'number' && status >= 500);
}

export function createTransactionSender(options: TransactionSenderOptions): TransactionSender {
  const {
    pool,
    feeEstimator,
    jitoRouter,
    jitoEnabled = false,
    tipLamports = 1000n,
    maxRetries = 5,
    retryBaseMs = 250,
    confirmation,
    onMessageBuilt,
  } = options;
  const logger = options.logger ?? noopLogger;
  const metrics = options.metrics ?? getDefaultMetrics();
  const random = options.random ?? Math.random;

  if (jitoEnabled && !jitoRouter) {
    throw new Error('jitoEnabled requires a jitoRouter');
  }

  async function send(request: SendRequest): Promise<SendResult> {
    const { signer, instructions } = request;
    const maxRebuilds = confirmation?.enabled ? options.maxBlockhashRebuilds ?? 0 : 0;

    let rebuilds = 0;
    for (;;) {
      const { baseResult, wireBase64, lastValidBlockHeight } = await buildSignSubmit(signer, instructions);

      if (!confirmation?.enabled) {
        return baseResult;
      }

      try {
        // Confirmation requested: block until the transaction reaches the
        // target commitment, rebroadcasting on cadence, or throw on blockhash
        // expiry / timeout.
        const confirmationResult = await confirmTransaction({
          pool,
          signature: baseResult.signature,
          wireBase64,
          lastValidBlockHeight,
          options: confirmation,
          logger,
          metrics,
        });
        // Record the transaction-status lifecycle on the existing
        // tx_submitted_total instrument (no new instrument — the SDK keeps
        // exactly six). `confirmed` means the target commitment was reached;
        // `failed` means it landed with an on-chain error.
        const route = baseResult.jitoUsed ? 'jito' : 'rpc';
        metrics.txSubmittedTotal.add(1, { route, outcome: confirmationResult.confirmed ? 'confirmed' : 'failed' });
        return {
          ...baseResult,
          confirmed: confirmationResult.confirmed,
          confirmationStatus: confirmationResult.confirmationStatus,
          slot: confirmationResult.slot,
          rebuilds,
        };
      } catch (error) {
        // On expiry, rebuild with a fresh blockhash + fee and resubmit, rather
        // than surfacing a dead transaction. A new blockhash means a new
        // signature, so this is a brand-new submission — never a resend of the
        // expired bytes.
        if (error instanceof BlockhashExpiredError && rebuilds < maxRebuilds) {
          rebuilds += 1;
          metrics.txRetriesTotal.add(1, { reason: 'blockhash-expired-rebuild' });
          logger.warn({ rebuilds, err: error.message }, 'blockhash expired; rebuilding with a fresh blockhash');
          continue;
        }
        // Terminal confirmation failure — record the lifecycle outcome.
        const route = baseResult.jitoUsed ? 'jito' : 'rpc';
        if (error instanceof BlockhashExpiredError) {
          metrics.txSubmittedTotal.add(1, { route, outcome: 'expired' });
        } else if (error instanceof ConfirmationTimeoutError) {
          metrics.txSubmittedTotal.add(1, { route, outcome: 'confirm-timeout' });
        }
        throw error;
      }
    }
  }

  /**
   * Builds the message (fee instructions first, optional Jito tip last), signs
   * it, and submits via Jito (with RPC fallback) or RPC. Returns the submit
   * result plus the wire bytes and blockhash lifetime needed for confirmation.
   * Re-invoked on each rebuild with a fresh blockhash + fee estimate.
   */
  async function buildSignSubmit(
    signer: TransactionSigner,
    instructions: readonly PayloadInstruction[],
  ): Promise<{ baseResult: SendResult; wireBase64: ReturnType<typeof getBase64EncodedWireTransaction>; lastValidBlockHeight: bigint }> {
    const fee = await feeEstimator.estimate();
    const blockhashRpc = await pool.getConnection();
    const { value: lifetime } = await blockhashRpc.getLatestBlockhash().send();

    // Resolve the tip destination BEFORE building the message: appending an
    // instruction to an already-signed serialized transaction changes the
    // message bytes and invalidates every signature; tips must therefore be
    // part of the message at signing time.
    let tipAccount: Address | undefined;
    if (jitoEnabled && jitoRouter) {
      tipAccount = await jitoRouter.getTipAccount();
    }

    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) =>
        appendTransactionMessageInstructions(
          [
            // FIRST: compute budget instructions from the fee estimate.
            getSetComputeUnitLimitInstruction({ units: fee.computeUnitLimit }),
            getSetComputeUnitPriceInstruction({ microLamports: fee.microLamports }),
            // Then the caller's payload.
            ...instructions,
            // LAST: the Jito tip transfer, when routing through Jito.
            ...(tipAccount
              ? [getTransferSolInstruction({ source: signer, destination: tipAccount, amount: tipLamports })]
              : []),
          ],
          m,
        ),
    );
    onMessageBuilt?.(message as unknown as { instructions: readonly PayloadInstruction[] });

    const signed = await signTransactionMessageWithSigners(message);
    const wireBase64 = getBase64EncodedWireTransaction(signed);
    const wireBytes = Uint8Array.from(Buffer.from(wireBase64, 'base64'));
    const signatureBytes = (signed.signatures as Record<string, Uint8Array | null>)[signer.address];
    if (!signatureBytes) {
      throw new Error('fee payer signature missing after signing');
    }
    const signature = getBase58Decoder().decode(signatureBytes);

    let baseResult: SendResult;
    if (jitoEnabled && jitoRouter) {
      try {
        const bundleId = await jitoRouter.sendBundle([wireBytes]);
        metrics.txSubmittedTotal.add(1, { route: 'jito', outcome: 'success' });
        baseResult = { signature, jitoUsed: true, attempts: 1, bundleId };
      } catch (error) {
        if (!isJitoFallbackError(error)) {
          metrics.txSubmittedTotal.add(1, { route: 'jito', outcome: 'error' });
          throw error;
        }
        // Block engine 5xx/timeout → degrade gracefully to plain RPC. The
        // already-signed transaction still carries the tip instruction; the
        // tip is simply paid to the tip account without bundle semantics.
        logger.warn({ err: (error as Error).message }, 'jito submission failed; falling back to RPC');
        metrics.txSubmittedTotal.add(1, { route: 'jito', outcome: 'fallback' });
        baseResult = await submitViaRpc(signature, wireBase64);
      }
    } else {
      baseResult = await submitViaRpc(signature, wireBase64);
    }

    return { baseResult, wireBase64, lastValidBlockHeight: lifetime.lastValidBlockHeight };
  }

  // RPC path with exponential backoff: delay = retryBaseMs * 2^retryIndex,
  // plus up to 50% multiplicative jitter. attempts = 1 + maxRetries.
  // wireBase64 keeps Kit's branded Base64EncodedWireTransaction type so
  // sendTransaction accepts it without a cast.
  async function submitViaRpc(
    signature: string,
    wireBase64: ReturnType<typeof getBase64EncodedWireTransaction>,
  ): Promise<SendResult> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const rpc = await pool.getConnection();
      try {
        await rpc.sendTransaction(wireBase64, { encoding: 'base64' }).send();
        pool.recordSuccess(rpc);
        metrics.txSubmittedTotal.add(1, { route: 'rpc', outcome: 'success' });
        return { signature, jitoUsed: false, attempts: attempt + 1 };
      } catch (error) {
        lastError = error;
        pool.recordFailure(rpc);
        const reason = error instanceof Error ? error.name : 'unknown';
        metrics.txRetriesTotal.add(1, { reason });
        logger.warn({ attempt: attempt + 1, err: error instanceof Error ? error.message : String(error) }, 'send failed');
        if (attempt < maxRetries) {
          const delayMs = retryBaseMs * 2 ** attempt * (1 + random() * 0.5);
          await sleep(delayMs);
        }
      }
    }

    metrics.txSubmittedTotal.add(1, { route: 'rpc', outcome: 'exhausted' });
    throw new AllRetriesExhaustedError(`transaction submission failed after ${maxRetries + 1} attempts`, {
      attempts: maxRetries + 1,
      signature,
      lastError: lastError instanceof Error ? lastError.message : String(lastError),
    });
  }

  return { send };
}
