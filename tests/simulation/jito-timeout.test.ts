import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { address, type TransactionSigner } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import type { RpcPool } from '../../src/rpc/RpcPool.js';
import type { FeeEstimator } from '../../src/transaction/FeeEstimator.js';
import { JitoRouter, type FetchLike } from '../../src/transaction/JitoRouter.js';
import { createTransactionSender, type PayloadInstruction } from '../../src/transaction/TransactionSender.js';
import { blockhashLifetime, createMockRpc } from '../helpers/mocks.js';

const BLOCK_ENGINE_URL = 'https://mainnet.block-engine.jito.wtf:443';
const SIGNER = address('96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5');

const signer = {
  address: SIGNER,
  signTransactions: (txs: readonly unknown[]) =>
    Promise.resolve(txs.map(() => Object.freeze({ [SIGNER]: new Uint8Array(64).fill(5) }))),
} as unknown as TransactionSigner;

const feeEstimator = {
  estimate: () => Promise.resolve({ microLamports: 100n, computeUnitLimit: 200_000, source: 'test' }),
} as unknown as FeeEstimator;

function payload(): PayloadInstruction {
  return getTransferSolInstruction({
    source: signer,
    destination: address('HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe'),
    amount: 1n,
  }) as unknown as PayloadInstruction;
}

describe('simulation: Jito Block Engine timeout', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('times out a hung sendBundle and falls back to RPC', async () => {
    const sendTransaction = vi.fn(() => Promise.resolve('sig'));
    const rpc = createMockRpc({ getLatestBlockhash: blockhashLifetime, sendTransaction });
    const pool = {
      getConnection: () => Promise.resolve(rpc),
      recordSuccess: vi.fn(),
      recordFailure: vi.fn(),
    } as unknown as RpcPool;

    // getTipAccounts answers immediately; sendBundle hangs forever.
    const fetchFn: FetchLike = (_url, init) => {
      const body = JSON.parse(init.body) as { method: string; id: number };
      if (body.method === 'getTipAccounts') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ jsonrpc: '2.0', id: body.id, result: ['So11111111111111111111111111111111111111112'] }),
        });
      }
      return new Promise(() => {}); // sendBundle never resolves
    };

    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn, requestTimeoutMs: 5_000 });
    const sender = createTransactionSender({
      pool,
      feeEstimator,
      jitoEnabled: true,
      jitoRouter: router,
    });

    const promise = sender.send({ signer, instructions: [payload()] });
    await vi.advanceTimersByTimeAsync(5_000); // trip the Jito request timeout
    const result = await promise;

    expect(result.jitoUsed).toBe(false);
    expect(result.bundleId).toBeUndefined();
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });
});
