import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcPool } from '../../src/rpc/RpcPool.js';
import { FeeEstimator } from '../../src/transaction/FeeEstimator.js';
import { createMockRpc } from '../helpers/mocks.js';

const LIMITED = 'http://limited';
const HEALTHY = 'http://healthy';

function http429() {
  return Object.assign(new Error('HTTP 429 Too Many Requests'), {
    status: 429,
    headers: { 'retry-after': '5' },
  });
}

describe('simulation: endpoint returns HTTP 429 with Retry-After: 5', () => {
  let pool: RpcPool;

  beforeEach(() => {
    vi.useFakeTimers();
    pool = new RpcPool(
      {
        endpoints: [LIMITED, HEALTHY],
        healthCheckIntervalMs: 10_000,
        maxLatencyMs: 3_000,
        maxSlotLag: 150,
        circuitBreakerThreshold: 5,
        circuitBreakerResetMs: 30_000,
      },
      {
        rpcFactory: (endpoint) =>
          endpoint === LIMITED
            ? createMockRpc({ getSlot: () => Promise.reject(http429()) })
            : createMockRpc({ getSlot: () => Promise.resolve(9_000n) }),
      },
    );
    pool.start();
  });

  afterEach(() => {
    pool.stop();
    vi.useRealTimers();
  });

  it('opens the circuit breaker for the rate-limited endpoint', async () => {
    await vi.advanceTimersByTimeAsync(40_000); // 4 failed cycles
    expect(pool.loadBalancer.getCircuitState(LIMITED)).toBe('CLOSED');
    await vi.advanceTimersByTimeAsync(10_000); // 5th failure crosses the threshold
    expect(pool.loadBalancer.getCircuitState(LIMITED)).toBe('OPEN');
    expect(pool.loadBalancer.getCircuitState(HEALTHY)).toBe('CLOSED');
  });

  it('honors Retry-After: routes around the throttled endpoint while it cools down', async () => {
    // One health cycle records the 429 with Retry-After: 5 → 5s cooldown.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pool.loadBalancer.getCircuitState(LIMITED)).toBe('CLOSED'); // 1 failure, not yet open
    expect(pool.loadBalancer.getCooldownRemainingMs(LIMITED)).toBeGreaterThan(0);

    // While cooling down, selection avoids LIMITED even though its circuit is CLOSED.
    for (let i = 0; i < 20; i += 1) {
      expect(pool.loadBalancer.selectEndpoint()).toBe(HEALTHY);
    }
  });
});

describe('simulation: FeeEstimator under 429', () => {
  it('switches to the next source after the RPC source returns 429', async () => {
    const rpc = createMockRpc({
      getRecentPrioritizationFees: () => Promise.reject(http429()),
    });
    const estimator = new FeeEstimator({
      pool: { getConnection: () => Promise.resolve(rpc) },
      defaultMicroLamports: 1_000n,
      secondarySource: { name: 'secondary-source', estimate: () => Promise.resolve(7_777n) },
    });
    const estimate = await estimator.estimate();
    expect(estimate.source).toBe('secondary-source');
    expect(estimate.microLamports).toBe(7_777n);
  });
});
