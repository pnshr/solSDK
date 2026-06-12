import { describe, expect, it } from 'vitest';
import { CONFIG_DEFAULTS, loadConfig } from '../../src/config.js';
import { ConfigValidationError } from '../../src/errors.js';

describe('loadConfig', () => {
  it('applies the documented defaults', () => {
    const config = loadConfig({ endpoints: ['http://a'] });
    expect(config).toEqual({
      endpoints: ['http://a'],
      healthCheckIntervalMs: 10_000,
      maxLatencyMs: 3_000,
      maxSlotLag: 150,
      circuitBreakerThreshold: 5,
      circuitBreakerResetMs: 30_000,
      maxRetries: 5,
      retryBaseMs: 250,
      jitoEnabled: false,
      blockEngineUrl: 'https://mainnet.block-engine.jito.wtf:443',
      tipLamports: 1_000n,
      tipAccountsTtlMs: 600_000,
      defaultMicroLamports: 1_000n,
      observability: {},
    });
    expect(CONFIG_DEFAULTS.tipLamports).toBe(1_000n);
  });

  it('coerces bigint keys from number and string (JSON cannot carry bigint)', () => {
    const config = loadConfig({ endpoints: ['http://a'], tipLamports: 5000, defaultMicroLamports: '7500' });
    expect(config.tipLamports).toBe(5_000n);
    expect(config.defaultMicroLamports).toBe(7_500n);
  });

  it('rejects missing or empty endpoints', () => {
    expect(() => loadConfig({ endpoints: [] })).toThrowError(ConfigValidationError);
    expect(() => loadConfig({} as never)).toThrowError(ConfigValidationError);
  });

  it('rejects non-positive numbers with per-key details', () => {
    try {
      loadConfig({ endpoints: ['http://a'], maxRetries: -1 });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigValidationError);
      expect((error as ConfigValidationError).details.key).toBe('maxRetries');
    }
  });

  it('rejects uncoercible bigint values', () => {
    expect(() => loadConfig({ endpoints: ['http://a'], tipLamports: 'not-a-number' })).toThrowError(
      ConfigValidationError,
    );
    expect(() => loadConfig({ endpoints: ['http://a'], tipLamports: 1.5 })).toThrowError(ConfigValidationError);
  });

  it('rejects invalid jitoEnabled and blockEngineUrl', () => {
    expect(() => loadConfig({ endpoints: ['http://a'], jitoEnabled: 'yes' as never })).toThrowError(
      ConfigValidationError,
    );
    expect(() => loadConfig({ endpoints: ['http://a'], blockEngineUrl: 'ftp://nope' })).toThrowError(
      ConfigValidationError,
    );
  });
});
