import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcPool } from '../../src/rpc/RpcPool.js';
import { createMockRpc } from '../helpers/mocks.js';

const SLOW = 'http://slow';
const FAST = 'http://fast';

describe('simulation: latency spike on endpoint[0]', () => {
  let pool: RpcPool;

  beforeEach(() => {
    vi.useFakeTimers();
    pool = new RpcPool(
      {
        endpoints: [SLOW, FAST],
        healthCheckIntervalMs: 10_000,
        maxLatencyMs: 3_000,
        maxSlotLag: 150,
        circuitBreakerThreshold: 5,
        circuitBreakerResetMs: 30_000,
      },
      {
        rpcFactory: (endpoint) =>
          endpoint === SLOW
            ? createMockRpc({
                // responds, but only after 4000ms (driven by fake timers)
                getSlot: () => new Promise((resolve) => setTimeout(() => resolve(5_000n), 4_000)),
              })
            : createMockRpc({ getSlot: () => Promise.resolve(5_000n) }),
      },
    );
    pool.start();
  });

  afterEach(() => {
    pool.stop();
    vi.useRealTimers();
  });

  it('marks the slow endpoint unhealthy and drops its weight to 1', async () => {
    // cycle starts at t=10000; the slow probe resolves at t=14000
    await vi.advanceTimersByTimeAsync(14_000);

    // 1. HealthChecker marks endpoint[0] unhealthy (latencyMs > 3000).
    const health = pool.loadBalancer.getHealth(SLOW);
    expect(health.healthy).toBe(false);
    expect(health.latencyMs).toBe(4_000);
    expect(pool.loadBalancer.getHealth(FAST).healthy).toBe(true);

    // 2. LoadBalancer drops endpoint[0] weight to 1.
    expect(pool.loadBalancer.getWeight(SLOW)).toBe(1);
    expect(pool.loadBalancer.getWeight(FAST)).toBeGreaterThan(1);
  });
});
