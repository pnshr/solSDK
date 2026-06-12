import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import { RpcPool } from '../../src/rpc/RpcPool.js';
import { createMockRpc } from '../helpers/mocks.js';

const E0 = 'http://e0';
const E1 = 'http://e1';
const E2 = 'http://e2';

describe('simulation: network drop on endpoint[0]', () => {
  let pool: RpcPool;
  let rpcs: Map<string, Rpc<SolanaRpcApi>>;

  beforeEach(() => {
    vi.useFakeTimers();
    rpcs = new Map();
    pool = new RpcPool(
      {
        endpoints: [E0, E1, E2],
        healthCheckIntervalMs: 10_000,
        maxLatencyMs: 3_000,
        maxSlotLag: 150,
        circuitBreakerThreshold: 5,
        circuitBreakerResetMs: 30_000,
      },
      {
        rpcFactory: (endpoint) => {
          const rpc =
            endpoint === E0
              ? createMockRpc({
                  getSlot: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
                })
              : createMockRpc({ getSlot: () => Promise.resolve(5_000n) });
          rpcs.set(endpoint, rpc);
          return rpc;
        },
      },
    );
    pool.start();
  });

  afterEach(() => {
    pool.stop();
    vi.useRealTimers();
  });

  it('marks endpoint[0] unhealthy, opens its circuit, routes around it, then probes again', async () => {
    // 1. After 2 health cycles, endpoint[0] is unhealthy.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pool.loadBalancer.getHealth(E0).healthy).toBe(false);
    expect(pool.loadBalancer.getHealth(E1).healthy).toBe(true);
    expect(pool.loadBalancer.getHealth(E2).healthy).toBe(true);
    expect(pool.loadBalancer.getCircuitState(E0)).toBe('CLOSED'); // 2 failures < threshold

    // 2. After circuitBreakerThreshold (5) failed cycles, its circuit is OPEN.
    await vi.advanceTimersByTimeAsync(30_000); // cycles 3..5
    expect(pool.loadBalancer.getCircuitState(E0)).toBe('OPEN');

    // 3. getConnection() returns endpoint[1] or endpoint[2] exclusively.
    for (let i = 0; i < 30; i += 1) {
      const rpc = await pool.getConnection();
      expect([rpcs.get(E1), rpcs.get(E2)]).toContain(rpc);
    }

    // 4. After circuitBreakerResetMs, its circuit is HALF_OPEN. Health checks
    // are stopped first so the next failed probe does not immediately
    // re-open it before the assertion.
    pool.healthChecker.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pool.loadBalancer.getCircuitState(E0)).toBe('HALF_OPEN');
  });
});
