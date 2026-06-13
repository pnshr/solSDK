import { describe, expect, it, vi } from 'vitest';
import { address, getBase58Decoder, type TransactionSigner } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { JitoBundleError } from '../../src/errors.js';
import type { RpcPool } from '../../src/rpc/RpcPool.js';
import type { FeeEstimator } from '../../src/transaction/FeeEstimator.js';
import { FALLBACK_TIP_ACCOUNTS, JitoRouter, type FetchLike } from '../../src/transaction/JitoRouter.js';
import { createTransactionSender, type PayloadInstruction } from '../../src/transaction/TransactionSender.js';
import { blockhashLifetime, createMockRpc, type MockRpcHandlers } from '../helpers/mocks.js';

const BLOCK_ENGINE_URL = 'https://mainnet.block-engine.jito.wtf:443';
const LIVE_TIP_ACCOUNTS = [
  'So11111111111111111111111111111111111111112',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  'Stake11111111111111111111111111111111111111',
  'Vote111111111111111111111111111111111111111',
  'SysvarRent111111111111111111111111111111111',
  'SysvarC1ock11111111111111111111111111111111',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
];

interface RecordedCall {
  url: string;
  httpMethod: string;
  rpcMethod: string;
  params: unknown[];
}

type Responder = (rpcMethod: string, params: unknown[], id: number) => { status?: number; payload?: unknown };

function mockFetch(respond: Responder): { fetchFn: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn: FetchLike = (url, init) => {
    const body = JSON.parse(init.body) as { method: string; params: unknown[]; id: number };
    calls.push({ url, httpMethod: init.method, rpcMethod: body.method, params: body.params });
    const { status = 200, payload } = respond(body.method, body.params, body.id);
    return Promise.resolve({
      ok: status < 400,
      status,
      json: () => Promise.resolve(payload ?? {}),
    });
  };
  return { fetchFn, calls };
}

const SIGNER_ADDRESS = address('96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5');

const fakeSigner = {
  address: SIGNER_ADDRESS,
  signTransactions: (transactions: readonly unknown[]) =>
    Promise.resolve(transactions.map(() => Object.freeze({ [SIGNER_ADDRESS]: new Uint8Array(64).fill(9) }))),
} as unknown as TransactionSigner;

const fakeFeeEstimator = {
  estimate: () => Promise.resolve({ microLamports: 100n, computeUnitLimit: 200_000, source: 'test' }),
} as unknown as FeeEstimator;

function fakePool(handlers: MockRpcHandlers = {}) {
  const rpc = createMockRpc({
    getLatestBlockhash: blockhashLifetime,
    sendTransaction: () => Promise.resolve('sig'),
    ...handlers,
  });
  return {
    getConnection: () => Promise.resolve(rpc),
    recordSuccess: vi.fn(),
    recordFailure: vi.fn(),
  } as unknown as RpcPool;
}

function payload(): PayloadInstruction {
  return getTransferSolInstruction({
    source: fakeSigner,
    destination: address('HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe'),
    amount: 1n,
  }) as unknown as PayloadInstruction;
}

describe('JitoRouter Block Engine contract', () => {
  it('POSTs sendBundle as JSON-RPC to the single bundles endpoint and returns the bundle id', async () => {
    const { fetchFn, calls } = mockFetch((method, _params, id) => ({
      payload: { jsonrpc: '2.0', result: method === 'sendBundle' ? 'bundle-uuid-123' : [], id },
    }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    const signedBytes = new Uint8Array([1, 2, 3, 4]);

    const bundleId = await router.sendBundle([signedBytes]);

    expect(bundleId).toBe('bundle-uuid-123');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BLOCK_ENGINE_URL}/api/v1/bundles`);
    expect(calls[0].httpMethod).toBe('POST');
    expect(calls[0].rpcMethod).toBe('sendBundle');
    expect(calls[0].params).toEqual([[getBase58Decoder().decode(signedBytes)]]);
  });

  it('throws JitoBundleError carrying the upstream JSON-RPC error message', async () => {
    const { fetchFn } = mockFetch((_method, _params, id) => ({
      payload: { jsonrpc: '2.0', error: { code: -32602, message: 'bundle too large' }, id },
    }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.sendBundle([new Uint8Array([1])])).rejects.toThrowError(/bundle too large/);
  });

  it('getTipAccount returns one of the live accounts and caches the list', async () => {
    let tipAccountCalls = 0;
    const { fetchFn } = mockFetch((method, _params, id) => {
      if (method === 'getTipAccounts') tipAccountCalls += 1;
      return { payload: { jsonrpc: '2.0', result: LIVE_TIP_ACCOUNTS, id } };
    });
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });

    const first = await router.getTipAccount();
    const second = await router.getTipAccount();

    expect(LIVE_TIP_ACCOUNTS).toContain(first);
    expect(LIVE_TIP_ACCOUNTS).toContain(second);
    expect(tipAccountCalls).toBe(1); // second call served from cache
  });

  it('getTipAccount falls back to FALLBACK_TIP_ACCOUNTS when getTipAccounts fails', async () => {
    const { fetchFn } = mockFetch(() => ({ status: 500, payload: {} }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    const account = await router.getTipAccount();
    expect(FALLBACK_TIP_ACCOUNTS).toContain(account);
  });

  it('getBundleStatuses unwraps the result value', async () => {
    const status = {
      bundle_id: 'bundle-uuid-123',
      transactions: ['sig1'],
      slot: 123,
      confirmation_status: 'finalized',
      err: null,
    };
    const { fetchFn, calls } = mockFetch((_method, _params, id) => ({
      payload: { jsonrpc: '2.0', result: { context: { slot: 124 }, value: [status] }, id },
    }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.getBundleStatuses(['bundle-uuid-123'])).resolves.toEqual([status]);
    expect(calls[0].params).toEqual([['bundle-uuid-123']]);
  });

  it('getInflightBundleStatuses unwraps the result value', async () => {
    const inflight = { bundle_id: 'bundle-uuid-123', status: 'Pending', landed_slot: null };
    const { fetchFn, calls } = mockFetch((_method, _params, id) => ({
      payload: { jsonrpc: '2.0', result: { value: [inflight] }, id },
    }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.getInflightBundleStatuses(['bundle-uuid-123'])).resolves.toEqual([inflight]);
    expect(calls[0].rpcMethod).toBe('getInflightBundleStatuses');
  });

  it('returns [] when getBundleStatuses result has no value field', async () => {
    const { fetchFn } = mockFetch((_method, _params, id) => ({ payload: { jsonrpc: '2.0', result: {}, id } }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.getBundleStatuses(['x'])).resolves.toEqual([]);
  });

  it('throws JitoBundleError on a non-2xx HTTP status', async () => {
    const { fetchFn } = mockFetch(() => ({ status: 500, payload: {} }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.sendBundle([new Uint8Array([1])])).rejects.toThrowError(/HTTP 500/);
  });

  it('defaults to the built-in global fetch (never the undici package)', async () => {
    // Regression guard: JitoRouter once defaulted to an imported `undici`
    // fetch, and merely importing undici corrupts Node's built-in global
    // fetch (UND_ERR_INVALID_ARG), breaking every Kit RPC call. The default
    // must stay globalThis.fetch.
    const original = globalThis.fetch;
    const spy = vi.fn((_url: string, _init: unknown) =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ jsonrpc: '2.0', result: 'bundle-x', id: 1 }) }),
    );
    globalThis.fetch = spy as unknown as typeof globalThis.fetch;
    try {
      const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL }); // no fetchFn injected
      await expect(router.sendBundle([new Uint8Array([1, 2, 3])])).resolves.toBe('bundle-x');
      expect(spy).toHaveBeenCalledOnce();
      expect(spy.mock.calls[0][0]).toBe(`${BLOCK_ENGINE_URL}/api/v1/bundles`);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('refetches tip accounts after the cache TTL expires', async () => {
    vi.useFakeTimers();
    try {
      let fetches = 0;
      const { fetchFn } = mockFetch((method, _params, id) => {
        if (method === 'getTipAccounts') fetches += 1;
        return { payload: { jsonrpc: '2.0', result: LIVE_TIP_ACCOUNTS, id } };
      });
      const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn, tipAccountsTtlMs: 1_000 });
      await router.getTipAccount();
      expect(fetches).toBe(1);
      await router.getTipAccount();
      expect(fetches).toBe(1); // cached
      vi.advanceTimersByTime(1_001);
      await router.getTipAccount();
      expect(fetches).toBe(2); // refetched after TTL
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TransactionSender ↔ JitoRouter integration', () => {
  it('routes through Jito and surfaces jitoUsed=true with the bundle id', async () => {
    const { fetchFn, calls } = mockFetch((method, _params, id) => ({
      payload: {
        jsonrpc: '2.0',
        result: method === 'sendBundle' ? 'bundle-uuid-123' : LIVE_TIP_ACCOUNTS,
        id,
      },
    }));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    const sender = createTransactionSender({
      pool: fakePool(),
      feeEstimator: fakeFeeEstimator,
      jitoEnabled: true,
      jitoRouter: router,
      tipLamports: 1_000n,
    });

    const result = await sender.send({ signer: fakeSigner, instructions: [payload()] });

    expect(result.jitoUsed).toBe(true);
    expect(result.bundleId).toBe('bundle-uuid-123');
    expect(calls.map((c) => c.rpcMethod)).toEqual(['getTipAccounts', 'sendBundle']);
    // every Block Engine call hits the single POST endpoint
    for (const call of calls) {
      expect(call.url).toBe(`${BLOCK_ENGINE_URL}/api/v1/bundles`);
      expect(call.httpMethod).toBe('POST');
    }
  });

  it('falls back to RPC when sendBundle returns 503', async () => {
    const sendTransaction = vi.fn(() => Promise.resolve('sig'));
    const { fetchFn } = mockFetch((method, _params, id) =>
      method === 'sendBundle'
        ? { status: 503, payload: {} }
        : { payload: { jsonrpc: '2.0', result: LIVE_TIP_ACCOUNTS, id } },
    );
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    const sender = createTransactionSender({
      pool: fakePool({ sendTransaction }),
      feeEstimator: fakeFeeEstimator,
      jitoEnabled: true,
      jitoRouter: router,
    });

    const result = await sender.send({ signer: fakeSigner, instructions: [payload()] });

    expect(result.jitoUsed).toBe(false);
    expect(result.bundleId).toBeUndefined();
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('wraps transport failures in JitoBundleError', async () => {
    const failingFetch: FetchLike = () => Promise.reject(new Error('socket hang up'));
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn: failingFetch });
    await expect(router.sendBundle([new Uint8Array([1])])).rejects.toBeInstanceOf(JitoBundleError);
  });
});
