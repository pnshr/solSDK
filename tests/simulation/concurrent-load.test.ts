import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import { RpcPool } from '../../src/rpc/RpcPool.js';
import { createMockRpc } from '../helpers/mocks.js';

const FAST = 'http://fast';
const MID = 'http://mid';
const SLOW = 'http://slow';

describe('simulation: concurrent load distribution', () => {
  let pool: RpcPool;
  let rpcs: Map<string, Rpc<SolanaRpcApi>>;

  beforeEach(() => {
    vi.useFakeTimers();
    rpcs = new Map();
    pool = new RpcPool(
      {
        endpoints: [FAST, MID, SLOW],
        healthCheckIntervalMs: 10_000,
        maxLatencyMs: 3_000,
        maxSlotLag: 150,
        circuitBreakerThreshold: 5,
        circuitBreakerResetMs: 30_000,
      },
      {
        rpcFactory: (endpoint) => {
          const rpc = createMockRpc({ getSlot: () => Promise.resolve(5_000n) });
          rpcs.set(endpoint, rpc);
          return rpc;
        },
      },
    );
    // Latencies set weights: fast=100 (no sample capped), so assign explicit latencies.
    pool.loadBalancer.setHealth(FAST, { healthy: true, latencyMs: 50, slotLag: 0 }); // weight 20
    pool.loadBalancer.setHealth(MID, { healthy: true, latencyMs: 100, slotLag: 0 }); // weight 10
    pool.loadBalancer.setHealth(SLOW, { healthy: true, latencyMs: 200, slotLag: 0 }); // weight 5
  });

  afterEach(() => {
    pool.stop();
    vi.useRealTimers();
  });

  it('distributes parallel getConnection calls in proportion to inverse-latency weight', async () => {
    // 350 parallel calls; smooth WRR is deterministic, so the split should be
    // exactly proportional to weights 20:10:5 (i.e. 200:100:50).
    const results = await Promise.all(Array.from({ length: 350 }, () => pool.getConnection()));
    const counts = new Map<Rpc<SolanaRpcApi>, number>();
    for (const rpc of results) counts.set(rpc, (counts.get(rpc) ?? 0) + 1);

    expect(counts.get(rpcs.get(FAST)!)).toBe(200);
    expect(counts.get(rpcs.get(MID)!)).toBe(100);
    expect(counts.get(rpcs.get(SLOW)!)).toBe(50);
  });

  it('never starves a healthy endpoint under sustained load', async () => {
    const seen = new Set<Rpc<SolanaRpcApi>>();
    for (let i = 0; i < 100; i += 1) {
      seen.add(await pool.getConnection());
    }
    expect(seen.size).toBe(3); // all three endpoints get traffic
  });
});
