import { describe, expect, it } from 'vitest';
import { JitoBundleError } from '../../src/errors.js';
import { FeeEstimator, STATIC_SOURCE } from '../../src/transaction/FeeEstimator.js';
import { JitoRouter, type FetchLike } from '../../src/transaction/JitoRouter.js';
import { createMockRpc } from '../helpers/mocks.js';

const BLOCK_ENGINE_URL = 'https://mainnet.block-engine.jito.wtf:443';

function jsonResponse(payload: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(payload) });
}

describe('simulation: malformed RPC fee response', () => {
  it('falls back to the static source when prioritization fees are malformed', async () => {
    // Items are missing the `prioritizationFee` field → BigInt(undefined) throws
    // inside the source, which the estimator treats as a source failure.
    const rpc = createMockRpc({
      getRecentPrioritizationFees: () => Promise.resolve([{ slot: 1n }, { slot: 2n }] as never),
    });
    const estimator = new FeeEstimator({
      pool: { getConnection: () => Promise.resolve(rpc) },
      defaultMicroLamports: 4_242n,
    });
    const estimate = await estimator.estimate();
    expect(estimate.source).toBe(STATIC_SOURCE);
    expect(estimate.microLamports).toBe(4_242n);
  });
});

describe('simulation: malformed Jito response', () => {
  it('rejects a 200 response missing both result and error (no bundle id)', async () => {
    const fetchFn: FetchLike = () => jsonResponse({ jsonrpc: '2.0', id: 1 });
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    // No JSON-RPC error field but no bundle id either → malformed success.
    const assertion = expect(router.sendBundle([new Uint8Array([1])])).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(JitoBundleError);
      expect((error as JitoBundleError).details.malformed).toBe(true);
      return true;
    });
    await assertion;
  });

  it('rejects an empty-string bundle id as malformed', async () => {
    const fetchFn: FetchLike = () => jsonResponse({ jsonrpc: '2.0', id: 1, result: '' });
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.sendBundle([new Uint8Array([1])])).rejects.toBeInstanceOf(JitoBundleError);
  });

  it('throws JitoBundleError on a non-JSON body (json() rejects)', async () => {
    const fetchFn: FetchLike = () =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('Unexpected token < in JSON')) });
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.sendBundle([new Uint8Array([1])])).rejects.toBeInstanceOf(JitoBundleError);
  });

  it('surfaces a malformed getBundleStatuses payload as an empty list', async () => {
    const fetchFn: FetchLike = () => jsonResponse({ jsonrpc: '2.0', id: 1, result: 'not-an-object' });
    const router = new JitoRouter({ blockEngineUrl: BLOCK_ENGINE_URL, fetchFn });
    await expect(router.getBundleStatuses(['x'])).resolves.toEqual([]);
  });
});
