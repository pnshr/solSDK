import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { address, type TransactionSigner } from '@solana/kit';
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from '@solana-program/compute-budget';
import { getTransferSolInstruction } from '@solana-program/system';
import { AllRetriesExhaustedError, BlockhashExpiredError, JitoBundleError } from '../../../src/errors.js';
import type { RpcPool } from '../../../src/rpc/RpcPool.js';
import type { FeeEstimator } from '../../../src/transaction/FeeEstimator.js';
import type { JitoRouter } from '../../../src/transaction/JitoRouter.js';
import {
  createTransactionSender,
  type PayloadInstruction,
  type TransactionSenderOptions,
} from '../../../src/transaction/TransactionSender.js';
import { blockhashLifetime, createMockRpc, type MockRpcHandlers } from '../../helpers/mocks.js';

const SIGNER_ADDRESS = address('96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5');
const DESTINATION = address('HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe');
const TIP_ACCOUNT = address('Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY');

/** Deterministic fake signer: no WebCrypto, safe under fake timers. */
const fakeSigner = {
  address: SIGNER_ADDRESS,
  signTransactions: (transactions: readonly unknown[]) =>
    Promise.resolve(transactions.map(() => Object.freeze({ [SIGNER_ADDRESS]: new Uint8Array(64).fill(1) }))),
} as unknown as TransactionSigner;

const fakeFeeEstimator = {
  estimate: () => Promise.resolve({ microLamports: 1_234n, computeUnitLimit: 200_000, source: 'test' }),
} as unknown as FeeEstimator;

function fakePool(handlers: MockRpcHandlers) {
  const rpc = createMockRpc({ getLatestBlockhash: blockhashLifetime, ...handlers });
  return {
    getConnection: () => Promise.resolve(rpc),
    recordSuccess: vi.fn(),
    recordFailure: vi.fn(),
  } as unknown as RpcPool;
}

function payload(): PayloadInstruction {
  return getTransferSolInstruction({
    source: fakeSigner,
    destination: DESTINATION,
    amount: 1n,
  }) as unknown as PayloadInstruction;
}

function build(options: Partial<TransactionSenderOptions> & { handlers?: MockRpcHandlers } = {}) {
  const { handlers, ...rest } = options;
  return createTransactionSender({
    pool: fakePool(handlers ?? { sendTransaction: () => Promise.resolve('sig') }),
    feeEstimator: fakeFeeEstimator,
    random: () => 0,
    ...rest,
  });
}

describe('TransactionSender message assembly', () => {
  it('places the fee instructions first and the Jito tip last', async () => {
    let captured: { instructions: readonly PayloadInstruction[] } | undefined;
    const jitoRouter = {
      getTipAccount: () => Promise.resolve(TIP_ACCOUNT),
      sendBundle: vi.fn(() => Promise.resolve('bundle-uuid-123')),
    } as unknown as JitoRouter;
    const sender = build({
      jitoEnabled: true,
      jitoRouter,
      tipLamports: 5_000n,
      onMessageBuilt: (message) => {
        captured = message;
      },
    });

    await sender.send({ signer: fakeSigner, instructions: [payload()] });

    expect(captured).toBeDefined();
    const instructions = captured!.instructions as Array<{
      programAddress: string;
      accounts?: Array<{ address: string }>;
      data?: Uint8Array;
    }>;
    expect(instructions).toHaveLength(4);

    const limitIx = getSetComputeUnitLimitInstruction({ units: 200_000 });
    const priceIx = getSetComputeUnitPriceInstruction({ microLamports: 1_234n });
    expect(instructions[0].programAddress).toBe(limitIx.programAddress);
    expect(instructions[0].data).toEqual(limitIx.data);
    expect(instructions[1].programAddress).toBe(priceIx.programAddress);
    expect(instructions[1].data).toEqual(priceIx.data);

    const tip = instructions[3];
    const expectedTip = getTransferSolInstruction({ source: fakeSigner, destination: TIP_ACCOUNT, amount: 5_000n });
    expect(tip.programAddress).toBe(expectedTip.programAddress);
    expect(tip.accounts?.map((a) => a.address)).toEqual(expectedTip.accounts.map((a) => a.address));
    expect(tip.data).toEqual(expectedTip.data);
  });
});

describe('TransactionSender Jito routing', () => {
  it('sets jitoUsed=true and surfaces the bundle id on Jito success', async () => {
    const jitoRouter = {
      getTipAccount: () => Promise.resolve(TIP_ACCOUNT),
      sendBundle: vi.fn(() => Promise.resolve('bundle-uuid-123')),
    } as unknown as JitoRouter;
    const sender = build({ jitoEnabled: true, jitoRouter });

    const result = await sender.send({ signer: fakeSigner, instructions: [payload()] });

    expect(result.jitoUsed).toBe(true);
    expect(result.bundleId).toBe('bundle-uuid-123');
    expect(result.attempts).toBe(1);
    expect(typeof result.signature).toBe('string');
    expect(result.signature.length).toBeGreaterThan(0);
  });

  it('falls back to RPC on a Jito 503 and sets jitoUsed=false', async () => {
    const sendTransaction = vi.fn(() => Promise.resolve('sig'));
    const jitoRouter = {
      getTipAccount: () => Promise.resolve(TIP_ACCOUNT),
      sendBundle: vi.fn(() => Promise.reject(new JitoBundleError('block engine returned HTTP 503', { status: 503 }))),
    } as unknown as JitoRouter;
    const sender = build({ jitoEnabled: true, jitoRouter, handlers: { sendTransaction } });

    const result = await sender.send({ signer: fakeSigner, instructions: [payload()] });

    expect(result.jitoUsed).toBe(false);
    expect(result.bundleId).toBeUndefined();
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('falls back to RPC on a malformed Jito success (no bundle id)', async () => {
    const sendTransaction = vi.fn(() => Promise.resolve('sig'));
    const jitoRouter = {
      getTipAccount: () => Promise.resolve(TIP_ACCOUNT),
      sendBundle: vi.fn(() =>
        Promise.reject(new JitoBundleError('malformed sendBundle result', { malformed: true })),
      ),
    } as unknown as JitoRouter;
    const sender = build({ jitoEnabled: true, jitoRouter, handlers: { sendTransaction } });

    const result = await sender.send({ signer: fakeSigner, instructions: [payload()] });

    expect(result.jitoUsed).toBe(false);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('does not fall back on non-5xx Jito errors', async () => {
    const sendTransaction = vi.fn(() => Promise.resolve('sig'));
    const jitoRouter = {
      getTipAccount: () => Promise.resolve(TIP_ACCOUNT),
      sendBundle: vi.fn(() => Promise.reject(new JitoBundleError('invalid bundle', { code: -32602 }))),
    } as unknown as JitoRouter;
    const sender = build({ jitoEnabled: true, jitoRouter, handlers: { sendTransaction } });

    await expect(sender.send({ signer: fakeSigner, instructions: [payload()] })).rejects.toBeInstanceOf(
      JitoBundleError,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });
});

describe('TransactionSender retry backoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries with exponential delays (base*2^n, jitter pinned to 0)', async () => {
    let calls = 0;
    const sendTransaction = vi.fn(() => {
      calls += 1;
      return calls <= 2 ? Promise.reject(new Error('node is behind')) : Promise.resolve('sig');
    });
    const sender = build({ handlers: { sendTransaction }, maxRetries: 5, retryBaseMs: 250 });

    const promise = sender.send({ signer: fakeSigner, instructions: [payload()] });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // first retry after exactly 250ms
    await vi.advanceTimersByTimeAsync(249);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);

    // second retry after exactly 500ms more
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);

    const result = await promise;
    expect(result.attempts).toBe(3);
    expect(result.jitoUsed).toBe(false);
  });

  it('throws AllRetriesExhaustedError after 1 + maxRetries attempts', async () => {
    const sendTransaction = vi.fn(() => Promise.reject(new Error('always failing')));
    const sender = build({ handlers: { sendTransaction }, maxRetries: 2, retryBaseMs: 100 });

    const promise = sender.send({ signer: fakeSigner, instructions: [payload()] });
    const assertion = expect(promise).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AllRetriesExhaustedError);
      expect((error as AllRetriesExhaustedError).details.attempts).toBe(3);
      expect((error as AllRetriesExhaustedError).details.lastError).toBe('always failing');
      return true;
    });
    await vi.runAllTimersAsync();
    await assertion;
    expect(sendTransaction).toHaveBeenCalledTimes(3);
  });
});

describe('TransactionSender confirmation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('blocks until confirmed and enriches the result with confirmation fields', async () => {
    let polls = 0;
    const sender = build({
      handlers: {
        sendTransaction: () => Promise.resolve('sig'),
        getBlockHeight: () => Promise.resolve(50n),
        getSignatureStatuses: () => {
          polls += 1;
          const value = polls >= 2 ? [{ slot: 808n, confirmationStatus: 'confirmed', err: null }] : [null];
          return Promise.resolve({ value });
        },
      },
      confirmation: { enabled: true, commitment: 'confirmed', pollIntervalMs: 1_000, rebroadcastIntervalMs: 0 },
    });

    const promise = sender.send({ signer: fakeSigner, instructions: [payload()] });
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;
    expect(result.jitoUsed).toBe(false);
    expect(result.confirmed).toBe(true);
    expect(result.confirmationStatus).toBe('confirmed');
    expect(result.slot).toBe(808n);
  });

  it('omits confirmation fields entirely when confirmation is not requested', async () => {
    const sender = build({ handlers: { sendTransaction: () => Promise.resolve('sig') } });
    const result = await sender.send({ signer: fakeSigner, instructions: [payload()] });
    expect(result.confirmed).toBeUndefined();
    expect(result.confirmationStatus).toBeUndefined();
    expect(result.slot).toBeUndefined();
  });

  it('auto-rebuilds with a fresh blockhash on expiry, then confirms', async () => {
    // blockHeight 2000 > lastValidBlockHeight 1000 (from blockhashLifetime) →
    // the first confirmation attempt expires immediately. After one rebuild,
    // the status reaches 'confirmed'.
    let confirmAttempts = 0;
    const sender = build({
      handlers: {
        sendTransaction: () => Promise.resolve('sig'),
        getBlockHeight: () => Promise.resolve(2_000n),
        getSignatureStatuses: () => {
          // Each build→confirm enters here; only succeed on the 2nd attempt.
          confirmAttempts += 1;
          const value =
            confirmAttempts >= 2 ? [{ slot: 1n, confirmationStatus: 'confirmed', err: null }] : [null];
          return Promise.resolve({ value });
        },
      },
      confirmation: { enabled: true, commitment: 'confirmed', pollIntervalMs: 1_000, rebroadcastIntervalMs: 0 },
      maxBlockhashRebuilds: 2,
    });

    const promise = sender.send({ signer: fakeSigner, instructions: [payload()] });
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;
    expect(result.confirmed).toBe(true);
    expect(result.rebuilds).toBe(1);
  });

  it('records the confirmation lifecycle outcome on tx_submitted_total', async () => {
    const add = vi.fn();
    const fakeMetrics = {
      txSubmittedTotal: { add },
      txRetriesTotal: { add: vi.fn() },
    } as unknown as NonNullable<TransactionSenderOptions['metrics']>;
    const sender = build({
      handlers: {
        sendTransaction: () => Promise.resolve('sig'),
        getBlockHeight: () => Promise.resolve(50n),
        getSignatureStatuses: () => Promise.resolve({ value: [{ slot: 1n, confirmationStatus: 'confirmed', err: null }] }),
      },
      confirmation: { enabled: true, commitment: 'confirmed', rebroadcastIntervalMs: 0 },
      metrics: fakeMetrics,
    });

    const promise = sender.send({ signer: fakeSigner, instructions: [payload()] });
    await vi.advanceTimersByTimeAsync(0);
    await promise;
    expect(add).toHaveBeenCalledWith(1, { route: 'rpc', outcome: 'confirmed' });
  });

  it('surfaces BlockhashExpiredError when rebuilds are exhausted (default 0)', async () => {
    const sender = build({
      handlers: {
        sendTransaction: () => Promise.resolve('sig'),
        getBlockHeight: () => Promise.resolve(2_000n), // always expired
        getSignatureStatuses: () => Promise.resolve({ value: [null] }),
      },
      confirmation: { enabled: true, rebroadcastIntervalMs: 0 },
    });
    const promise = sender.send({ signer: fakeSigner, instructions: [payload()] });
    const assertion = expect(promise).rejects.toBeInstanceOf(BlockhashExpiredError);
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
  });
});
