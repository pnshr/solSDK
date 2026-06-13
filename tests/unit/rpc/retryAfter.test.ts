import { describe, expect, it } from 'vitest';
import { parseRetryAfter } from '../../../src/rpc/retryAfter.js';

describe('parseRetryAfter', () => {
  it('returns seconds-as-ms for a 429 with a numeric Retry-After header', () => {
    const err = Object.assign(new Error('429'), { status: 429, headers: { 'retry-after': '5' } });
    expect(parseRetryAfter(err)).toBe(5_000);
  });

  it('parses an HTTP-date Retry-After relative to now', () => {
    const now = () => Date.parse('2026-01-01T00:00:00Z');
    const err = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:10 GMT' },
    });
    expect(parseRetryAfter(err, now)).toBe(10_000);
  });

  it('detects 429 from the message when no status field is present', () => {
    const err = Object.assign(new Error('server responded 429 Too Many Requests'), {
      headers: { 'retry-after': '2' },
    });
    expect(parseRetryAfter(err)).toBe(2_000);
  });

  it('applies a default cooldown for a 429 without a Retry-After header', () => {
    expect(parseRetryAfter(Object.assign(new Error('429')))).toBe(1_000);
  });

  it('reads Retry-After from a nested response.headers', () => {
    const err = { status: 429, response: { headers: { 'Retry-After': '3' } } };
    expect(parseRetryAfter(err)).toBe(3_000);
  });

  it('returns undefined for non-rate-limit errors', () => {
    expect(parseRetryAfter(new Error('ECONNREFUSED'))).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('nope')).toBeUndefined();
    expect(parseRetryAfter(Object.assign(new Error('500'), { status: 500 }))).toBeUndefined();
  });

  it('falls back to the default cooldown for an unparseable Retry-After', () => {
    const err = Object.assign(new Error('429'), { status: 429, headers: { 'retry-after': 'not-a-date' } });
    expect(parseRetryAfter(err)).toBe(1_000);
  });
});
