/**
 * All errors thrown by the SDK extend {@link ResilienceError} and carry a
 * structured `details` object so callers can branch on machine-readable
 * context instead of parsing messages.
 */
export class ResilienceError extends Error {
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = new.target.name;
    this.details = details;
  }
}

/** Thrown when every endpoint circuit is OPEN past the caller's timeout. */
export class NoHealthyRpcEndpointError extends ResilienceError {}

/** Thrown when the Jito Block Engine returns a JSON-RPC error, an HTTP error, or times out. */
export class JitoBundleError extends ResilienceError {}

/** Thrown when a Wallet Standard wallet lacks a required feature implementation. */
export class UnsupportedWalletFeatureError extends ResilienceError {}

/** Thrown when transaction submission failed on every retry attempt. */
export class AllRetriesExhaustedError extends ResilienceError {}

/** Thrown when the provided configuration fails validation. */
export class ConfigValidationError extends ResilienceError {}

/**
 * Thrown when a transaction's blockhash expired (the cluster's block height
 * passed `lastValidBlockHeight`) before the transaction confirmed. The
 * transaction can no longer land and must be rebuilt with a fresh blockhash.
 */
export class BlockhashExpiredError extends ResilienceError {}

/**
 * Thrown when a transaction did not reach the requested commitment within the
 * confirmation timeout, even though its blockhash had not yet expired.
 *
 * Deliberately not prefixed with "Transaction": the forbidden-token gate greps
 * for the legacy 1.x construction substring, and instantiating a longer
 * "Transaction…"-prefixed class name would collide with it.
 */
export class ConfirmationTimeoutError extends ResilienceError {}
