import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlockhashExpiredError, ConfirmationTimeoutError } from '../../../src/errors.js';
import type { RpcPool } from '../../../src/rpc/RpcPool.js';
import { confirmTransaction } from '../../../src/transaction/confirmation.js';
import { createMockRpc, type MockRpcHandlers } from '../../helpers/mocks.js';

function poolWith(handlers: MockRpcHandlers): RpcPool {
  const rpc = createMockRpc(handlers);
  return { getConnection: () => Promise.resolve(rpc) } as unknown as RpcPool;
}

const SIG = 'TestSig1111111111111111111111111111111111111';

describe('confirmTransaction', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves confirmed once the signature reaches the target commitment', async () => {
    let polls = 0;
    const pool = poolWith({
      getBlockHeight: () => Promise.resolve(100n),
      getSignatureStatuses: () => {
        polls += 1;
        // null until the 3rd poll, then 'confirmed'
        const value =
          polls >= 3
            ? [{ slot: 500n, confirmationStatus: 'confirmed', err: null }]
            : [null];
        return Promise.resolve({ value });
      },
    });

    const promise = confirmTransaction({
      pool,
      signature: SIG,
      wireBase64: 'AQID',
      lastValidBlockHeight: 1_000n,
      options: { enabled: true, commitment: 'confirmed', pollIntervalMs: 2_000, rebroadcastIntervalMs: 0 },
    });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(promise).resolves.toEqual({ confirmed: true, confirmationStatus: 'confirmed', slot: 500n });
  });

  it('treats "processed" as insufficient when the target is "finalized"', async () => {
    let polls = 0;
    const pool = poolWith({
      getBlockHeight: () => Promise.resolve(100n),
      getSignatureStatuses: () => {
        polls += 1;
        const reached = polls >= 2 ? 'finalized' : 'processed';
        return Promise.resolve({ value: [{ slot: 7n, confirmationStatus: reached, err: null }] });
      },
    });
    const promise = confirmTransaction({
      pool,
      signature: SIG,
      wireBase64: 'AQID',
      lastValidBlockHeight: 1_000n,
      options: { enabled: true, commitment: 'finalized', pollIntervalMs: 1_000, rebroadcastIntervalMs: 0 },
    });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(promise).resolves.toMatchObject({ confirmed: true, confirmationStatus: 'finalized' });
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  it('throws BlockhashExpiredError once block height passes lastValidBlockHeight', async () => {
    const pool = poolWith({
      getSignatureStatuses: () => Promise.resolve({ value: [null] }),
      getBlockHeight: () => Promise.resolve(1_001n), // already expired
    });
    const promise = confirmTransaction({
      pool,
      signature: SIG,
      wireBase64: 'AQID',
      lastValidBlockHeight: 1_000n,
      options: { enabled: true, pollIntervalMs: 1_000, rebroadcastIntervalMs: 0 },
    });
    const assertion = expect(promise).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BlockhashExpiredError);
      expect((error as BlockhashExpiredError).details.signature).toBe(SIG);
      return true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });

  it('rebroadcasts the same wire bytes on cadence while pending', async () => {
    const sendTransaction = vi.fn(() => Promise.resolve('sig'));
    const pool = poolWith({
      getSignatureStatuses: () => Promise.resolve({ value: [null] }),
      getBlockHeight: () => Promise.resolve(10n),
      sendTransaction,
    });
    const promise = confirmTransaction({
      pool,
      signature: SIG,
      wireBase64: 'WIREBYTES',
      lastValidBlockHeight: 1_000n,
      options: { enabled: true, pollIntervalMs: 1_000, rebroadcastIntervalMs: 2_000, timeoutMs: 5_000 },
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(ConfirmationTimeoutError);
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
    // rebroadcasts at t≈2000 and t≈4000, always the same bytes
    expect(sendTransaction).toHaveBeenCalled();
    for (const call of sendTransaction.mock.calls) {
      expect(call[0]).toBe('WIREBYTES');
    }
  });

  it('throws ConfirmationTimeoutError when the hard timeout elapses first', async () => {
    const pool = poolWith({
      getSignatureStatuses: () => Promise.resolve({ value: [null] }),
      getBlockHeight: () => Promise.resolve(10n), // never expires
    });
    const promise = confirmTransaction({
      pool,
      signature: SIG,
      wireBase64: 'AQID',
      lastValidBlockHeight: 1_000n,
      options: { enabled: true, pollIntervalMs: 1_000, rebroadcastIntervalMs: 0, timeoutMs: 3_000 },
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(ConfirmationTimeoutError);
    await vi.advanceTimersByTimeAsync(3_000);
    await assertion;
  });

  it('reports confirmed=false when the transaction lands with an on-chain error', async () => {
    const pool = poolWith({
      getBlockHeight: () => Promise.resolve(10n),
      getSignatureStatuses: () =>
        Promise.resolve({ value: [{ slot: 9n, confirmationStatus: 'confirmed', err: { InstructionError: [0, 'Custom'] } }] }),
    });
    const promise = confirmTransaction({
      pool,
      signature: SIG,
      wireBase64: 'AQID',
      lastValidBlockHeight: 1_000n,
      options: { enabled: true, rebroadcastIntervalMs: 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    await expect(promise).resolves.toMatchObject({ confirmed: false, confirmationStatus: 'confirmed', slot: 9n });
  });

  it('continues to timeout when rebroadcast itself fails (best-effort)', async () => {
    const pool = poolWith({
      getSignatureStatuses: () => Promise.resolve({ value: [null] }),
      getBlockHeight: () => Promise.resolve(10n),
      sendTransaction: () => Promise.reject(new Error('node busy')),
    });
    const promise = confirmTransaction({
      pool,
      signature: SIG,
      wireBase64: 'AQID',
      lastValidBlockHeight: 1_000n,
      options: { enabled: true, pollIntervalMs: 1_000, rebroadcastIntervalMs: 1_000, timeoutMs: 3_000 },
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(ConfirmationTimeoutError);
    await vi.advanceTimersByTimeAsync(3_000);
    await assertion;
  });
});
