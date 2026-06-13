/**
 * Extracts a cooldown duration (in milliseconds) from a rate-limit error.
 *
 * RPC providers signal throttling with HTTP 429 and an optional `Retry-After`
 * header, which is either an integer number of seconds or an HTTP date. We
 * honor it so the LoadBalancer can de-prioritise the throttled endpoint for
 * exactly as long as it asked, instead of hammering it until the circuit
 * breaker trips. Returns `undefined` when the error is not a rate-limit or
 * carries no usable hint.
 */
export function parseRetryAfter(error: unknown, now: () => number = Date.now): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const e = error as Record<string, unknown>;

  const status = e.status ?? e.statusCode ?? e.code;
  const message = String(e.message ?? '');
  const isRateLimit = status === 429 || status === '429' || /\b429\b/.test(message) || /too many requests/i.test(message);
  if (!isRateLimit) return undefined;

  const headers = (e.headers ?? (e.response as Record<string, unknown> | undefined)?.headers) as
    | Record<string, string>
    | undefined;
  const raw = headers?.['retry-after'] ?? headers?.['Retry-After'];
  if (raw == null) {
    // It is a rate-limit but gave no Retry-After: apply a conservative default
    // so the endpoint still gets a brief breather.
    return 1_000;
  }

  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);

  const dateMs = Date.parse(String(raw));
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - now());

  return 1_000;
}
