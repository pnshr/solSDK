import { describe, expect, it } from 'vitest';
import { FeeEstimator, p75, RPC_SOURCE, STATIC_SOURCE } from '../../../src/transaction/FeeEstimator.js';
import { createMockRpc } from '../../helpers/mocks.js';

function poolFor(rpc: ReturnType<typeof createMockRpc>) {
  return { getConnection: () => Promise.resolve(rpc) };
}

describe('p75', () => {
  it('uses nearest-rank on the ascending sort', () => {
    expect(p75([400n, 100n, 300n, 200n])).toBe(300n);
    expect(p75([5n])).toBe(5n);
    expect(p75([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n])).toBe(6n);
  });
});

describe('FeeEstimator', () => {
  it('returns the p75 of getRecentPrioritizationFees for a known fixture', async () => {
    const rpc = createMockRpc({
      getRecentPrioritizationFees: () =>
        Promise.resolve([
          { slot: 1n, prioritizationFee: 100n },
          { slot: 2n, prioritizationFee: 400n },
          { slot: 3n, prioritizationFee: 200n },
          { slot: 4n, prioritizationFee: 300n },
        ]),
    });
    const estimator = new FeeEstimator({ pool: poolFor(rpc), defaultMicroLamports: 1_000n });
    const estimate = await estimator.estimate();
    expect(estimate.microLamports).toBe(300n);
    expect(estimate.source).toBe(RPC_SOURCE);
    expect(estimate.computeUnitLimit).toBe(200_000);
  });

  it('falls back to the secondary source when the RPC source throws', async () => {
    const rpc = createMockRpc({
      getRecentPrioritizationFees: () => Promise.reject(new Error('boom')),
    });
    const estimator = new FeeEstimator({
      pool: poolFor(rpc),
      defaultMicroLamports: 1_000n,
      secondarySource: { name: 'secondary', estimate: () => Promise.resolve(5_000n) },
    });
    const estimate = await estimator.estimate();
    expect(estimate.microLamports).toBe(5_000n);
    expect(estimate.source).toBe('secondary');
  });

  it('falls back to the static source when all sources throw', async () => {
    const rpc = createMockRpc({
      getRecentPrioritizationFees: () => Promise.reject(new Error('boom')),
    });
    const estimator = new FeeEstimator({
      pool: poolFor(rpc),
      defaultMicroLamports: 1_234n,
      secondarySource: { name: 'secondary', estimate: () => Promise.reject(new Error('also boom')) },
    });
    const estimate = await estimator.estimate();
    expect(estimate.microLamports).toBe(1_234n);
    expect(estimate.source).toBe(STATIC_SOURCE);
  });

  it('treats an empty fee window as a source failure', async () => {
    const rpc = createMockRpc({
      getRecentPrioritizationFees: () => Promise.resolve([]),
    });
    const estimator = new FeeEstimator({ pool: poolFor(rpc), defaultMicroLamports: 777n });
    const estimate = await estimator.estimate();
    expect(estimate.microLamports).toBe(777n);
    expect(estimate.source).toBe(STATIC_SOURCE);
  });
});
