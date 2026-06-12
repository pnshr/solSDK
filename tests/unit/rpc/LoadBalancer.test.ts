import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadBalancer, type CircuitTransition } from '../../../src/rpc/LoadBalancer.js';

const ENDPOINTS = ['http://a', 'http://b'];

describe('LoadBalancer circuit breaker', () => {
  let lb: LoadBalancer;

  beforeEach(() => {
    vi.useFakeTimers();
    lb = new LoadBalancer(ENDPOINTS, { circuitBreakerThreshold: 5, circuitBreakerResetMs: 30_000 });
  });

  afterEach(() => {
    lb.dispose();
    vi.useRealTimers();
  });

  it('opens the circuit after circuitBreakerThreshold consecutive failures', () => {
    for (let i = 0; i < 4; i += 1) lb.recordFailure('http://a');
    expect(lb.getCircuitState('http://a')).toBe('CLOSED');
    lb.recordFailure('http://a');
    expect(lb.getCircuitState('http://a')).toBe('OPEN');
    expect(lb.getCircuitState('http://b')).toBe('CLOSED');
  });

  it('a success resets the consecutive failure count', () => {
    for (let i = 0; i < 4; i += 1) lb.recordFailure('http://a');
    lb.recordSuccess('http://a');
    for (let i = 0; i < 4; i += 1) lb.recordFailure('http://a');
    expect(lb.getCircuitState('http://a')).toBe('CLOSED');
  });

  it('transitions OPEN → HALF_OPEN after circuitBreakerResetMs', () => {
    for (let i = 0; i < 5; i += 1) lb.recordFailure('http://a');
    expect(lb.getCircuitState('http://a')).toBe('OPEN');
    vi.advanceTimersByTime(29_999);
    expect(lb.getCircuitState('http://a')).toBe('OPEN');
    vi.advanceTimersByTime(1);
    expect(lb.getCircuitState('http://a')).toBe('HALF_OPEN');
  });

  it('closes on a successful probe and re-opens on a failed one', () => {
    for (let i = 0; i < 5; i += 1) lb.recordFailure('http://a');
    vi.advanceTimersByTime(30_000);
    expect(lb.getCircuitState('http://a')).toBe('HALF_OPEN');
    lb.recordSuccess('http://a');
    expect(lb.getCircuitState('http://a')).toBe('CLOSED');

    for (let i = 0; i < 5; i += 1) lb.recordFailure('http://a');
    vi.advanceTimersByTime(30_000);
    expect(lb.getCircuitState('http://a')).toBe('HALF_OPEN');
    lb.recordFailure('http://a');
    expect(lb.getCircuitState('http://a')).toBe('OPEN');
  });

  it('emits transition events for every state change', () => {
    const transitions: CircuitTransition[] = [];
    lb.emitter.on('transition', (t: CircuitTransition) => transitions.push(t));
    for (let i = 0; i < 5; i += 1) lb.recordFailure('http://a');
    vi.advanceTimersByTime(30_000);
    lb.recordSuccess('http://a');
    expect(transitions).toEqual([
      { endpoint: 'http://a', from: 'CLOSED', to: 'OPEN' },
      { endpoint: 'http://a', from: 'OPEN', to: 'HALF_OPEN' },
      { endpoint: 'http://a', from: 'HALF_OPEN', to: 'CLOSED' },
    ]);
  });
});

describe('LoadBalancer weighted selection', () => {
  let lb: LoadBalancer;

  beforeEach(() => {
    vi.useFakeTimers();
    lb = new LoadBalancer(['http://fast', 'http://slow'], {});
  });

  afterEach(() => {
    lb.dispose();
    vi.useRealTimers();
  });

  it('favors lower-latency endpoints', () => {
    lb.setHealth('http://fast', { healthy: true, latencyMs: 50, slotLag: 0 });
    lb.setHealth('http://slow', { healthy: true, latencyMs: 500, slotLag: 0 });
    const counts: Record<string, number> = {};
    for (let i = 0; i < 110; i += 1) {
      const endpoint = lb.selectEndpoint()!;
      counts[endpoint] = (counts[endpoint] ?? 0) + 1;
    }
    // weights: fast = 1000/50 = 20, slow = 1000/500 = 2 → 10:1 split
    expect(counts['http://fast']).toBe(100);
    expect(counts['http://slow']).toBe(10);
  });

  it('drops unhealthy endpoints to weight 1', () => {
    lb.setHealth('http://fast', { healthy: false, latencyMs: 50, slotLag: 999 });
    expect(lb.getWeight('http://fast')).toBe(1);
    lb.setHealth('http://slow', { healthy: true, latencyMs: 100, slotLag: 0 });
    expect(lb.getWeight('http://slow')).toBe(10);
  });

  it('selects only endpoints with a CLOSED circuit', () => {
    for (let i = 0; i < 5; i += 1) lb.recordFailure('http://fast');
    for (let i = 0; i < 20; i += 1) {
      expect(lb.selectEndpoint()).toBe('http://slow');
    }
    for (let i = 0; i < 5; i += 1) lb.recordFailure('http://slow');
    expect(lb.selectEndpoint()).toBeUndefined();
  });
});
