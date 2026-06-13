import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeeEstimator, STATIC_SOURCE } from '../../../src/transaction/FeeEstimator.js';
import { HeliusFeeSource, type FetchLike } from '../../../src/transaction/HeliusFeeSource.js';
import { createMockRpc } from '../../helpers/mocks.js';

const RPC_URL = 'https://mainnet.helius-rpc.com/?api-key=test';

function jsonResponse(payload: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(payload) });
}

describe('HeliusFeeSource', () => {
  it('POSTs getPriorityFeeEstimate and returns rounded-up micro-lamports', async () => {
    let captured: { url: string; method: string; body: any } | undefined;
    const fetchFn: FetchLike = (url, init) => {
      captured = { url, method: init.method, body: JSON.parse(init.body) };
      return jsonResponse({ jsonrpc: '2.0', id: 'priority-fee', result: { priorityFeeEstimate: 4321.4 } });
    };
    const source = new HeliusFeeSource({ rpcUrl: RPC_URL, priorityLevel: 'High', fetchFn });

    const microLamports = await source.estimate();

    expect(microLamports).toBe(4322n); // ceil(4321.4)
    expect(source.name).toBe('helius');
    expect(captured?.method).toBe('POST');
    expect(captured?.url).toBe(RPC_URL);
    expect(captured?.body.method).toBe('getPriorityFeeEstimate');
    expect(captured?.body.params[0].options.priorityLevel).toBe('High');
  });

  it('throws on an HTTP error so the estimator can fall through', async () => {
    const fetchFn: FetchLike = () => jsonResponse({}, 500);
    const source = new HeliusFeeSource({ rpcUrl: RPC_URL, fetchFn });
    await expect(source.estimate()).rejects.toThrowError(/HTTP 500/);
  });

  it('throws on a JSON-RPC error field', async () => {
    const fetchFn: FetchLike = () =>
      jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'bad request' } });
    const source = new HeliusFeeSource({ rpcUrl: RPC_URL, fetchFn });
    await expect(source.estimate()).rejects.toThrowError(/bad request/);
  });

  it('throws when the estimate field is missing', async () => {
    const fetchFn: FetchLike = () => jsonResponse({ jsonrpc: '2.0', id: 1, result: {} });
    const source = new HeliusFeeSource({ rpcUrl: RPC_URL, fetchFn });
    await expect(source.estimate()).rejects.toThrowError(/no priorityFeeEstimate/);
  });

  describe('under fake timers', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('times out a hung request', async () => {
      const fetchFn: FetchLike = () => new Promise(() => {}); // never resolves
      const source = new HeliusFeeSource({ rpcUrl: RPC_URL, fetchFn, timeoutMs: 3_000 });
      const promise = source.estimate();
      const assertion = expect(promise).rejects.toThrowError(/timed out after 3000ms/);
      await vi.advanceTimersByTimeAsync(3_000);
      await assertion;
    });
  });

  it('serves as the FeeEstimator secondary source and is used when RPC fails', async () => {
    const rpc = createMockRpc({ getRecentPrioritizationFees: () => Promise.reject(new Error('rpc down')) });
    const fetchFn: FetchLike = () =>
      jsonResponse({ jsonrpc: '2.0', id: 1, result: { priorityFeeEstimate: 9000 } });
    const estimator = new FeeEstimator({
      pool: { getConnection: () => Promise.resolve(rpc) },
      defaultMicroLamports: 1_000n,
      secondarySource: new HeliusFeeSource({ rpcUrl: RPC_URL, fetchFn }),
    });
    const estimate = await estimator.estimate();
    expect(estimate.source).toBe('helius');
    expect(estimate.microLamports).toBe(9000n);
  });

  it('falls through to the static default when Helius also fails', async () => {
    const rpc = createMockRpc({ getRecentPrioritizationFees: () => Promise.reject(new Error('rpc down')) });
    const fetchFn: FetchLike = () => jsonResponse({}, 503);
    const estimator = new FeeEstimator({
      pool: { getConnection: () => Promise.resolve(rpc) },
      defaultMicroLamports: 2_500n,
      secondarySource: new HeliusFeeSource({ rpcUrl: RPC_URL, fetchFn }),
    });
    const estimate = await estimator.estimate();
    expect(estimate.source).toBe(STATIC_SOURCE);
    expect(estimate.microLamports).toBe(2_500n);
  });
});
