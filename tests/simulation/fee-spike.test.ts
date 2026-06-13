import { describe, expect, it } from 'vitest';
import { FeeEstimator, RPC_SOURCE } from '../../src/transaction/FeeEstimator.js';
import { createMockRpc } from '../helpers/mocks.js';

/**
 * Fee-spike scenario: priority fees jump an order of magnitude between
 * estimates (congestion). The p75 source must track the spike so submissions
 * stay competitive, and a fresh estimate on each call (which the sender's
 * rebuild path relies on) picks up the new level.
 */
describe('simulation: priority fee spike', () => {
  it('tracks a sudden congestion spike through the p75 source', async () => {
    let congested = false;
    const rpc = createMockRpc({
      getRecentPrioritizationFees: () =>
        Promise.resolve(
          (congested ? [50_000n, 60_000n, 80_000n, 120_000n] : [100n, 150n, 200n, 300n]).map((prioritizationFee, i) => ({
            slot: BigInt(i),
            prioritizationFee,
          })),
        ),
    });
    const estimator = new FeeEstimator({
      pool: { getConnection: () => Promise.resolve(rpc) },
      defaultMicroLamports: 1_000n,
    });

    const calm = await estimator.estimate();
    expect(calm.source).toBe(RPC_SOURCE);
    expect(calm.microLamports).toBe(200n); // p75 of the calm window

    congested = true;
    const spike = await estimator.estimate();
    expect(spike.source).toBe(RPC_SOURCE);
    expect(spike.microLamports).toBe(80_000n); // p75 of the congested window
    expect(spike.microLamports).toBeGreaterThan(calm.microLamports * 100n);
  });
});
