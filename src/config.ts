import { ConfigValidationError } from './errors.js';

export interface OtlpObservabilityConfig {
  /** OTLP gRPC collector endpoint, e.g. `http://localhost:4317`. */
  endpoint?: string;
  /** Export interval for the periodic reader. Default 60000. */
  exportIntervalMs?: number;
}

export interface DatadogObservabilityConfig {
  /** DogStatsD agent host. Default `127.0.0.1`. */
  host?: string;
  /** DogStatsD agent UDP port. Default 8125. */
  port?: number;
  /** Metric name prefix, e.g. `myapp.`. Default empty. */
  prefix?: string;
  /** Export interval for the periodic reader. Default 10000. */
  exportIntervalMs?: number;
}

export interface ObservabilityConfig {
  otlp?: OtlpObservabilityConfig;
  datadog?: DatadogObservabilityConfig;
}

export interface Config {
  /** RPC endpoint URLs. Required, at least one. */
  endpoints: string[];
  healthCheckIntervalMs: number;
  maxLatencyMs: number;
  maxSlotLag: number;
  circuitBreakerThreshold: number;
  circuitBreakerResetMs: number;
  maxRetries: number;
  retryBaseMs: number;
  jitoEnabled: boolean;
  blockEngineUrl: string;
  tipLamports: bigint;
  tipAccountsTtlMs: number;
  defaultMicroLamports: bigint;
  observability: ObservabilityConfig;
}

/** Everything the user may omit; `endpoints` is the only required key. */
export type ConfigInput = Partial<Omit<Config, 'endpoints' | 'tipLamports' | 'defaultMicroLamports'>> & {
  endpoints: string[];
  // JSON cannot carry bigint, so config files may provide these as number or
  // decimal string; loadConfig coerces them to bigint.
  tipLamports?: bigint | number | string;
  defaultMicroLamports?: bigint | number | string;
};

export const CONFIG_DEFAULTS = {
  healthCheckIntervalMs: 10_000,
  maxLatencyMs: 3_000,
  maxSlotLag: 150,
  circuitBreakerThreshold: 5,
  circuitBreakerResetMs: 30_000,
  maxRetries: 5,
  retryBaseMs: 250,
  jitoEnabled: false,
  blockEngineUrl: 'https://mainnet.block-engine.jito.wtf:443',
  tipLamports: 1000n,
  tipAccountsTtlMs: 600_000,
  defaultMicroLamports: 1000n,
  observability: {} as ObservabilityConfig,
} as const;

function coerceBigint(key: string, value: bigint | number | string): bigint {
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) {
        throw new Error('not a safe integer');
      }
      return BigInt(value);
    }
    return BigInt(value);
  } catch {
    throw new ConfigValidationError(`config key "${key}" must be coercible to bigint`, {
      key,
      value: String(value),
      expected: 'bigint | integer | decimal string',
    });
  }
}

function requirePositiveNumber(key: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ConfigValidationError(`config key "${key}" must be a positive number`, {
      key,
      value,
      expected: 'positive number',
    });
  }
  return value;
}

/**
 * Validates a raw config object and fills in defaults. Throws
 * {@link ConfigValidationError} with per-key details on the first violation.
 */
export function loadConfig(input: ConfigInput): Config {
  if (input === null || typeof input !== 'object') {
    throw new ConfigValidationError('config must be an object', { value: input });
  }
  const { endpoints } = input;
  if (!Array.isArray(endpoints) || endpoints.length === 0 || !endpoints.every((e) => typeof e === 'string' && e.length > 0)) {
    throw new ConfigValidationError('config key "endpoints" must be a non-empty string array', {
      key: 'endpoints',
      value: endpoints,
      expected: 'string[] (non-empty)',
    });
  }

  const numberKeys = [
    'healthCheckIntervalMs',
    'maxLatencyMs',
    'maxSlotLag',
    'circuitBreakerThreshold',
    'circuitBreakerResetMs',
    'maxRetries',
    'retryBaseMs',
    'tipAccountsTtlMs',
  ] as const;

  const resolvedNumbers = {} as Record<(typeof numberKeys)[number], number>;
  for (const key of numberKeys) {
    const raw = input[key] ?? CONFIG_DEFAULTS[key];
    resolvedNumbers[key] = requirePositiveNumber(key, raw);
  }

  const jitoEnabled = input.jitoEnabled ?? CONFIG_DEFAULTS.jitoEnabled;
  if (typeof jitoEnabled !== 'boolean') {
    throw new ConfigValidationError('config key "jitoEnabled" must be a boolean', {
      key: 'jitoEnabled',
      value: jitoEnabled,
      expected: 'boolean',
    });
  }

  const blockEngineUrl = input.blockEngineUrl ?? CONFIG_DEFAULTS.blockEngineUrl;
  if (typeof blockEngineUrl !== 'string' || !/^https?:\/\//.test(blockEngineUrl)) {
    throw new ConfigValidationError('config key "blockEngineUrl" must be an http(s) URL', {
      key: 'blockEngineUrl',
      value: blockEngineUrl,
      expected: 'http(s) URL string',
    });
  }

  const observability = input.observability ?? CONFIG_DEFAULTS.observability;
  if (observability === null || typeof observability !== 'object') {
    throw new ConfigValidationError('config key "observability" must be an object', {
      key: 'observability',
      value: observability,
      expected: '{ otlp?, datadog? }',
    });
  }

  return {
    endpoints: [...endpoints],
    ...resolvedNumbers,
    jitoEnabled,
    blockEngineUrl,
    tipLamports: coerceBigint('tipLamports', input.tipLamports ?? CONFIG_DEFAULTS.tipLamports),
    defaultMicroLamports: coerceBigint(
      'defaultMicroLamports',
      input.defaultMicroLamports ?? CONFIG_DEFAULTS.defaultMicroLamports,
    ),
    observability,
  };
}
