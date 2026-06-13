/**
 * Weighted round-robin endpoint selection with a per-endpoint circuit
 * breaker (CLOSED → OPEN → HALF_OPEN). The LoadBalancer owns the breakers;
 * RpcPool consumes the state-transition emitter to implement its event-driven
 * wait when every circuit is OPEN.
 */
import { EventEmitter } from 'node:events';
import { noopLogger, type Logger } from '../logger.js';
import { Metrics, getDefaultMetrics } from '../observability/Metrics.js';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitTransition {
  endpoint: string;
  from: CircuitState;
  to: CircuitState;
}

export interface EndpointHealth {
  healthy: boolean;
  latencyMs: number;
  slotLag: number;
}

export interface LoadBalancerOptions {
  /** Consecutive failures before the circuit opens. Default 5. */
  circuitBreakerThreshold?: number;
  /** Time an OPEN circuit waits before transitioning to HALF_OPEN. Default 30000. */
  circuitBreakerResetMs?: number;
  logger?: Logger;
  metrics?: Metrics;
  /** Test seam for the cooldown clock. Defaults to Date.now. */
  now?: () => number;
}

interface EndpointSlot {
  endpoint: string;
  state: CircuitState;
  consecutiveFailures: number;
  resetTimer: NodeJS.Timeout | undefined;
  healthy: boolean;
  latencyMs: number;
  slotLag: number;
  /** Smooth weighted round-robin accumulator. */
  currentWeight: number;
  /** Epoch-ms until which this endpoint is de-prioritised (e.g. Retry-After). */
  cooldownUntil: number;
}

const MAX_WEIGHT = 100;

export class LoadBalancer {
  /** Emits `'transition'` with a {@link CircuitTransition} payload. */
  readonly emitter = new EventEmitter();

  private readonly slots = new Map<string, EndpointSlot>();
  private readonly threshold: number;
  private readonly resetMs: number;
  private readonly logger: Logger;
  private readonly metrics: Metrics;
  private readonly now: () => number;

  constructor(endpoints: readonly string[], options: LoadBalancerOptions = {}) {
    this.threshold = options.circuitBreakerThreshold ?? 5;
    this.resetMs = options.circuitBreakerResetMs ?? 30_000;
    this.logger = options.logger ?? noopLogger;
    this.metrics = options.metrics ?? getDefaultMetrics();
    this.now = options.now ?? Date.now;
    for (const endpoint of endpoints) {
      this.slots.set(endpoint, {
        endpoint,
        state: 'CLOSED',
        consecutiveFailures: 0,
        resetTimer: undefined,
        healthy: true,
        latencyMs: 0,
        slotLag: 0,
        currentWeight: 0,
        cooldownUntil: 0,
      });
    }
  }

  /**
   * De-prioritise an endpoint until `untilEpochMs` (e.g. after an HTTP 429
   * with a `Retry-After` header). A cooled-down endpoint is skipped by
   * {@link selectEndpoint} as long as another CLOSED endpoint is available;
   * if every CLOSED endpoint is cooling down, the cooldown is treated as
   * advisory and selection proceeds normally (better to try than to stall).
   */
  setCooldown(endpoint: string, untilEpochMs: number): void {
    const slot = this.mustGet(endpoint);
    if (untilEpochMs > slot.cooldownUntil) {
      slot.cooldownUntil = untilEpochMs;
      this.logger.info({ endpoint, untilEpochMs }, 'endpoint cooldown set');
    }
  }

  /** Remaining cooldown in ms (0 when not cooling down). */
  getCooldownRemainingMs(endpoint: string): number {
    return Math.max(0, this.mustGet(endpoint).cooldownUntil - this.now());
  }

  /**
   * Effective selection weight. Unhealthy endpoints are demoted to weight 1
   * (still selectable while their circuit is CLOSED); healthy endpoints scale
   * by inverse latency so faster endpoints receive proportionally more
   * traffic. An endpoint with no latency sample yet gets the maximum weight.
   */
  getWeight(endpoint: string): number {
    const slot = this.mustGet(endpoint);
    if (!slot.healthy) return 1;
    if (slot.latencyMs <= 0) return MAX_WEIGHT;
    return Math.min(MAX_WEIGHT, Math.max(1, Math.round(1000 / slot.latencyMs)));
  }

  getCircuitState(endpoint: string): CircuitState {
    return this.mustGet(endpoint).state;
  }

  getStates(): Record<string, CircuitState> {
    const states: Record<string, CircuitState> = {};
    for (const slot of this.slots.values()) states[slot.endpoint] = slot.state;
    return states;
  }

  getHealth(endpoint: string): EndpointHealth {
    const slot = this.mustGet(endpoint);
    return { healthy: slot.healthy, latencyMs: slot.latencyMs, slotLag: slot.slotLag };
  }

  setHealth(endpoint: string, health: EndpointHealth): void {
    const slot = this.mustGet(endpoint);
    slot.healthy = health.healthy;
    slot.latencyMs = health.latencyMs;
    slot.slotLag = health.slotLag;
  }

  /**
   * Smooth weighted round-robin over endpoints whose circuit is CLOSED.
   * Returns `undefined` when no circuit is CLOSED. Fully synchronous.
   */
  selectEndpoint(): string | undefined {
    const closed = [...this.slots.values()].filter((s) => s.state === 'CLOSED');
    if (closed.length === 0) return undefined;
    // Prefer endpoints not under a Retry-After cooldown; fall back to all
    // CLOSED endpoints only if every one of them is cooling down.
    const now = this.now();
    const available = closed.filter((s) => s.cooldownUntil <= now);
    const candidates = available.length > 0 ? available : closed;
    let totalWeight = 0;
    let best: EndpointSlot | undefined;
    for (const slot of candidates) {
      const weight = this.getWeight(slot.endpoint);
      totalWeight += weight;
      slot.currentWeight += weight;
      if (!best || slot.currentWeight > best.currentWeight) best = slot;
    }
    best!.currentWeight -= totalWeight;
    return best!.endpoint;
  }

  /** First endpoint whose circuit is HALF_OPEN, if any. */
  selectHalfOpen(): string | undefined {
    for (const slot of this.slots.values()) {
      if (slot.state === 'HALF_OPEN') return slot.endpoint;
    }
    return undefined;
  }

  /**
   * Records a successful request. Resets the failure streak; a success while
   * HALF_OPEN is the probe that closes the circuit.
   */
  recordSuccess(endpoint: string): void {
    const slot = this.mustGet(endpoint);
    slot.consecutiveFailures = 0;
    if (slot.state === 'HALF_OPEN') {
      this.transition(slot, 'CLOSED');
    }
  }

  /**
   * Records a failed request. Opens the circuit after
   * `circuitBreakerThreshold` consecutive failures; a failure while HALF_OPEN
   * is a failed probe and re-opens immediately.
   */
  recordFailure(endpoint: string): void {
    const slot = this.mustGet(endpoint);
    if (slot.state === 'OPEN') return;
    if (slot.state === 'HALF_OPEN') {
      this.open(slot);
      return;
    }
    slot.consecutiveFailures += 1;
    if (slot.consecutiveFailures >= this.threshold) {
      this.open(slot);
    }
  }

  /** Clears pending reset timers (for clean shutdown and tests). */
  dispose(): void {
    for (const slot of this.slots.values()) {
      if (slot.resetTimer) {
        clearTimeout(slot.resetTimer);
        slot.resetTimer = undefined;
      }
    }
    this.emitter.removeAllListeners();
  }

  private open(slot: EndpointSlot): void {
    this.transition(slot, 'OPEN');
    slot.consecutiveFailures = 0;
    if (slot.resetTimer) clearTimeout(slot.resetTimer);
    slot.resetTimer = setTimeout(() => {
      slot.resetTimer = undefined;
      this.transition(slot, 'HALF_OPEN');
    }, this.resetMs);
    // Keep the process free to exit even with an open circuit pending reset.
    slot.resetTimer.unref?.();
  }

  private transition(slot: EndpointSlot, to: CircuitState): void {
    const from = slot.state;
    if (from === to) return;
    slot.state = to;
    this.logger.info({ endpoint: slot.endpoint, from, to }, 'circuit state change');
    this.metrics.circuitStateChangesTotal.add(1, { endpoint: slot.endpoint, to_state: to });
    this.emitter.emit('transition', { endpoint: slot.endpoint, from, to } satisfies CircuitTransition);
  }

  private mustGet(endpoint: string): EndpointSlot {
    const slot = this.slots.get(endpoint);
    if (!slot) throw new Error(`unknown endpoint: ${endpoint}`);
    return slot;
  }
}
