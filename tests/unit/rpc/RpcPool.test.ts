import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import { NoHealthyRpcEndpointError } from '../../../src/errors.js';
import { RpcPool } from '../../../src/rpc/RpcPool.js';
import { createMockRpc } from '../../helpers/mocks.js';

const ENDPOINTS = ['http://a', 'http://b', 'http://c'];

function buildPool(overrides: { circuitBreakerResetMs?: number } = {}) {
  const rpcs = new Map<string, Rpc<SolanaRpcApi>>();
  const pool = new RpcPool(
    {
      endpoints: ENDPOINTS,
      healthCheckIntervalMs: 10_000,
      maxLatencyMs: 3_000,
      maxSlotLag: 150,
      circuitBreakerThreshold: 5,
      circuitBreakerResetMs: overrides.circuitBreakerResetMs ?? 30_000,
    },
    {
      rpcFactory: (endpoint) => {
        const rpc = createMockRpc({ getSlot: () => Promise.resolve(100n) });
        rpcs.set(endpoint, rpc);
        return rpc;
      },
    },
  );
  return { pool, rpcs };
}

function openCircuit(pool: RpcPool, endpoint: string) {
  for (let i = 0; i < 5; i += 1) pool.loadBalancer.recordFailure(endpoint);
}

describe('RpcPool.getConnection', () => {
  let pool: RpcPool;
  let rpcs: Map<string, Rpc<SolanaRpcApi>>;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    pool.stop();
    vi.useRealTimers();
  });

  it('returns a CLOSED endpoint without waiting on any timer', async () => {
    ({ pool, rpcs } = buildPool());
    let resolved: Rpc<SolanaRpcApi> | undefined;
    const promise = pool.getConnection().then((rpc) => {
      resolved = rpc;
      return rpc;
    });
    // Fake timers are active and never advanced: resolution can only come
    // from already-settled promises (microtasks).
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBeDefined();
    expect([...rpcs.values()]).toContain(await promise);
  });

  it('returns the HALF_OPEN endpoint when no circuit is CLOSED', async () => {
    ({ pool, rpcs } = buildPool());
    for (const endpoint of ENDPOINTS) openCircuit(pool, endpoint);
    // http://a opened first, so its reset timer fires first.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pool.loadBalancer.getCircuitState('http://a')).toBe('HALF_OPEN');
    const rpc = await pool.getConnection();
    expect(rpc).toBe(rpcs.get('http://a'));
  });

  it('with all circuits OPEN, resolves with the first endpoint that becomes HALF_OPEN', async () => {
    ({ pool, rpcs } = buildPool());
    for (const endpoint of ENDPOINTS) openCircuit(pool, endpoint);
    const promise = pool.getConnection({ timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(promise).resolves.toBe(rpcs.get('http://a'));
  });

  it('throws NoHealthyRpcEndpointError with circuit states after timeoutMs', async () => {
    ({ pool, rpcs } = buildPool({ circuitBreakerResetMs: 1_000_000_000 }));
    for (const endpoint of ENDPOINTS) openCircuit(pool, endpoint);
    const promise = pool.getConnection({ timeoutMs: 5_000 });
    const assertion = expect(promise).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(NoHealthyRpcEndpointError);
      expect((error as NoHealthyRpcEndpointError).details.circuitStates).toEqual({
        'http://a': 'OPEN',
        'http://b': 'OPEN',
        'http://c': 'OPEN',
      });
      return true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
  });
});

describe('RpcPool breaker feedback helpers', () => {
  let pool: RpcPool;

  beforeEach(() => {
    vi.useFakeTimers();
    ({ pool } = buildPool());
  });

  afterEach(() => {
    pool.stop();
    vi.useRealTimers();
  });

  it('maps a connection back to its endpoint and records success/failure', async () => {
    const rpc = await pool.getConnection();
    const endpoint = pool.endpointFor(rpc)!;
    expect(ENDPOINTS).toContain(endpoint);

    for (let i = 0; i < 5; i += 1) pool.recordFailure(rpc);
    expect(pool.loadBalancer.getCircuitState(endpoint)).toBe('OPEN');

    await vi.advanceTimersByTimeAsync(30_000);
    pool.recordSuccess(rpc);
    expect(pool.loadBalancer.getCircuitState(endpoint)).toBe('CLOSED');
  });

  it('ignores feedback for a connection not from this pool', () => {
    const foreign = createMockRpc({ getSlot: () => Promise.resolve(1n) });
    expect(pool.endpointFor(foreign)).toBeUndefined();
    expect(() => pool.recordSuccess(foreign)).not.toThrow();
    expect(() => pool.recordFailure(foreign)).not.toThrow();
  });

  it('throws for an unknown endpoint passed to rpcFor', () => {
    expect(() => pool.rpcFor('http://nope')).toThrowError(/unknown endpoint/);
  });
});
