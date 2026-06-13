// Public API surface of solana-resilience-sdk.

export {
  ResilienceError,
  NoHealthyRpcEndpointError,
  JitoBundleError,
  UnsupportedWalletFeatureError,
  AllRetriesExhaustedError,
  ConfigValidationError,
  BlockhashExpiredError,
  ConfirmationTimeoutError,
} from './errors.js';

export {
  loadConfig,
  CONFIG_DEFAULTS,
  type Config,
  type ConfigInput,
  type ObservabilityConfig,
  type OtlpObservabilityConfig,
  type DatadogObservabilityConfig,
} from './config.js';

export { noopLogger, type Logger, type LogFn } from './logger.js';

export { RpcPool, type RpcPoolOptions, type GetConnectionOptions } from './rpc/RpcPool.js';
export {
  LoadBalancer,
  type CircuitState,
  type CircuitTransition,
  type EndpointHealth,
  type LoadBalancerOptions,
} from './rpc/LoadBalancer.js';
export { HealthChecker, type HealthCheckerOptions, type EndpointSnapshot } from './rpc/HealthChecker.js';
export { parseRetryAfter } from './rpc/retryAfter.js';

export {
  createTransactionSender,
  type TransactionSender,
  type TransactionSenderOptions,
  type SendRequest,
  type SendResult,
  type PayloadInstruction,
} from './transaction/TransactionSender.js';
export {
  confirmTransaction,
  type Commitment,
  type ConfirmationOptions,
  type ConfirmationResult,
  type ConfirmTransactionParams,
} from './transaction/confirmation.js';
export {
  JitoRouter,
  FALLBACK_TIP_ACCOUNTS,
  type JitoRouterOptions,
  type BundleStatus,
  type InflightStatus,
  type FetchLike,
} from './transaction/JitoRouter.js';
export {
  FeeEstimator,
  p75,
  RPC_SOURCE,
  STATIC_SOURCE,
  type FeeEstimate,
  type FeeSource,
  type FeeEstimatorOptions,
} from './transaction/FeeEstimator.js';
export {
  HeliusFeeSource,
  type HeliusFeeSourceOptions,
  type HeliusPriorityLevel,
} from './transaction/HeliusFeeSource.js';

export {
  createWalletAdapterSigner,
  SIGN_TRANSACTION_FEATURE,
  type WalletLike,
  type WalletAccountLike,
} from './wallet/WalletAdapter.js';

export { Metrics, getDefaultMetrics, METER_NAME } from './observability/Metrics.js';
export { initObservability, type InitObservabilityOverrides } from './observability/initObservability.js';
export {
  DatadogStatsDExporter,
  type DatadogStatsDExporterOptions,
  type UdpSocketLike,
} from './observability/DatadogStatsDExporter.js';
