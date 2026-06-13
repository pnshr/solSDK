/**
 * Transport-only client for the Jito Block Engine. Every call is JSON-RPC 2.0
 * over HTTP POST to the single endpoint `{blockEngineUrl}/api/v1/bundles` —
 * there are no other endpoints and no query-string parameters.
 *
 * This class never inspects, mutates, or rebuilds transactions: it only
 * base58-encodes the signed bytes it is given and POSTs them. Tips are the
 * TransactionSender's responsibility (they must be part of the message at
 * signing time).
 */
import { address, getBase58Decoder, type Address } from '@solana/kit';
import { JitoBundleError } from '../errors.js';
import { noopLogger, type Logger } from '../logger.js';

// HTTP transport decision (recorded per the spec's "decisions as comments"):
// the default fetch is Node's built-in global fetch, NOT the `undici` package.
// Eagerly importing `undici` (even without calling it) corrupts the built-in
// global fetch on Node 24 — Kit's `createSolanaRpc` then fails every request
// with `invalid content-length header` (UND_ERR_INVALID_ARG), because two
// undici instances fight over the global dispatcher. The spec explicitly
// blesses built-in fetch ("Node 20+ built-in fetch is acceptable for Jito
// calls"). Callers needing connection pooling can still inject their own
// transport via the `fetchFn` option.

/** Minimal fetch surface so tests (and hosts) can inject their own client. */
export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface BundleStatus {
  bundle_id: string;
  transactions: string[];
  slot: number;
  confirmation_status: 'processed' | 'confirmed' | 'finalized';
  err: unknown;
}

export interface InflightStatus {
  bundle_id: string;
  status: 'Invalid' | 'Pending' | 'Failed' | 'Landed';
  landed_slot: number | null;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * The 8 well-known mainnet tip accounts, used only as a fallback when the
 * live `getTipAccounts` call fails.
 */
export const FALLBACK_TIP_ACCOUNTS: readonly Address[] = [
  address('96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5'),
  address('HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe'),
  address('Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY'),
  address('ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49'),
  address('DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh'),
  address('ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt'),
  address('DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL'),
  address('3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT'),
];

export interface JitoRouterOptions {
  blockEngineUrl: string;
  /** Tip account cache lifetime. Default 600000 (10 minutes). */
  tipAccountsTtlMs?: number;
  /** Per-request timeout. Default 5000. */
  requestTimeoutMs?: number;
  /** Custom HTTP transport (e.g. an undici dispatcher). Defaults to the built-in global fetch. */
  fetchFn?: FetchLike;
  /** Test seam for deterministic random tip-account picks. */
  random?: () => number;
  logger?: Logger;
}

export class JitoRouter {
  private readonly endpoint: string;
  private readonly tipAccountsTtlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly random: () => number;
  private readonly logger: Logger;
  private tipAccountsCache: { accounts: readonly Address[]; fetchedAt: number } | undefined;
  private requestId = 0;

  constructor(options: JitoRouterOptions) {
    this.endpoint = `${options.blockEngineUrl.replace(/\/+$/, '')}/api/v1/bundles`;
    this.tipAccountsTtlMs = options.tipAccountsTtlMs ?? 600_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
    this.random = options.random ?? Math.random;
    this.logger = options.logger ?? noopLogger;
  }

  /** Submits signed transactions as a bundle. Returns the bundle id. */
  async sendBundle(signedTxs: ReadonlyArray<Uint8Array>): Promise<string> {
    const decoder = getBase58Decoder();
    const encoded = signedTxs.map((bytes) => decoder.decode(bytes));
    const result = await this.rpcCall('sendBundle', [encoded]);
    // A 200 with no JSON-RPC `error` but a missing/blank `result` is a
    // malformed success: there is no bundle id to track. Treat it as a
    // failure (the sender then falls back to RPC) rather than returning an
    // undefined/empty id that would silently break getBundleStatuses.
    if (typeof result !== 'string' || result.length === 0) {
      throw new JitoBundleError('block engine returned a malformed sendBundle result (no bundle id)', {
        method: 'sendBundle',
        result,
        malformed: true,
      });
    }
    return result;
  }

  async getBundleStatuses(bundleIds: string[]): Promise<BundleStatus[]> {
    const result = (await this.rpcCall('getBundleStatuses', [bundleIds])) as { value?: BundleStatus[] };
    return result?.value ?? [];
  }

  async getInflightBundleStatuses(bundleIds: string[]): Promise<InflightStatus[]> {
    const result = (await this.rpcCall('getInflightBundleStatuses', [bundleIds])) as { value?: InflightStatus[] };
    return result?.value ?? [];
  }

  /**
   * Returns a RANDOM tip account (random picks spread bundles across tip
   * accounts and reduce write-lock contention). The account list is fetched
   * via `getTipAccounts` on first use and cached for `tipAccountsTtlMs`; when
   * the live fetch fails, a {@link FALLBACK_TIP_ACCOUNTS} entry is returned
   * without poisoning the cache.
   */
  async getTipAccount(): Promise<Address> {
    const now = Date.now();
    if (!this.tipAccountsCache || now - this.tipAccountsCache.fetchedAt >= this.tipAccountsTtlMs) {
      try {
        const result = (await this.rpcCall('getTipAccounts', [])) as string[];
        if (!Array.isArray(result) || result.length === 0) throw new Error('empty tip account list');
        this.tipAccountsCache = { accounts: result.map((a) => address(a)), fetchedAt: now };
      } catch (error) {
        this.logger.warn({ err: (error as Error).message }, 'getTipAccounts failed; using fallback list');
        return this.pick(FALLBACK_TIP_ACCOUNTS);
      }
    }
    return this.pick(this.tipAccountsCache.accounts);
  }

  private pick(accounts: readonly Address[]): Address {
    return accounts[Math.floor(this.random() * accounts.length)];
  }

  private async rpcCall(method: string, params: unknown[]): Promise<unknown> {
    this.requestId += 1;
    const body = JSON.stringify({ jsonrpc: '2.0', id: this.requestId, method, params });
    let timeoutHandle: NodeJS.Timeout | undefined;
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      // setTimeout-based race (instead of AbortSignal.timeout) so fake-timer
      // tests can drive the timeout deterministically.
      response = await Promise.race([
        this.fetchFn(this.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () =>
              reject(
                new JitoBundleError(`block engine request timed out after ${this.requestTimeoutMs}ms`, {
                  method,
                  timeout: true,
                }),
              ),
            this.requestTimeoutMs,
          );
          timeoutHandle.unref?.();
        }),
      ]);
    } catch (error) {
      if (error instanceof JitoBundleError) throw error;
      throw new JitoBundleError(`block engine request failed: ${(error as Error).message}`, {
        method,
        cause: (error as Error).message,
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    if (!response.ok) {
      throw new JitoBundleError(`block engine returned HTTP ${response.status}`, {
        method,
        status: response.status,
      });
    }
    let payload: JsonRpcResponse;
    try {
      payload = (await response.json()) as JsonRpcResponse;
    } catch (error) {
      // A 200 with a non-JSON body (gateway HTML, truncated stream) must not
      // leak a raw parser error; surface it as a JitoBundleError like any
      // other transport failure.
      throw new JitoBundleError(`block engine returned a non-JSON response: ${(error as Error).message}`, {
        method,
        status: response.status,
      });
    }
    if (payload.error) {
      throw new JitoBundleError(payload.error.message, {
        method,
        code: payload.error.code,
      });
    }
    return payload.result;
  }
}
