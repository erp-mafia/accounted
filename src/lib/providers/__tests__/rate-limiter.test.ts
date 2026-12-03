import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hkdfSync } from 'node:crypto';
import { TokenBucketRateLimiter, connectionRateKey } from '../rate-limiter';

/**
 * The local (no-Upstash) limiter must serve waiters in arrival order. Two
 * callers that both find the bucket empty used to set their own timeouts
 * that expired at the same instant; which woke first was platform-dependent,
 * which made "open invoices are requested before paid ones" (hydrateInvoices)
 * flip on CI while holding locally.
 */
describe('TokenBucketRateLimiter (local fallback)', () => {
  beforeEach(() => {
    for (const name of [
      'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
      'KV_REST_API_URL', 'KV_REST_API_TOKEN',
      'UPSTASH_STORAGE_KV_REST_API_URL', 'UPSTASH_STORAGE_KV_REST_API_TOKEN',
    ]) vi.stubEnv(name, '');
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('grants tokens immediately while the bucket has them', async () => {
    const limiter = new TokenBucketRateLimiter({ maxRequests: 2, windowMs: 1000 });
    await expect(limiter.acquire('connection')).resolves.toBeUndefined();
    await expect(limiter.acquire('connection')).resolves.toBeUndefined();
  });

  it('serves waiters in arrival order once the bucket is empty', async () => {
    const limiter = new TokenBucketRateLimiter({ maxRequests: 1, windowMs: 1000 });
    await limiter.acquire('connection'); // bucket empty

    const order: string[] = [];
    const a = limiter.acquire('connection').then(() => order.push('a'));
    const b = limiter.acquire('connection').then(() => order.push('b'));
    const c = limiter.acquire('connection').then(() => order.push('c'));

    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all([a, b, c]);
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('gives each connection its own window', async () => {
    const limiter = new TokenBucketRateLimiter({ maxRequests: 1, windowMs: 1000 });
    await limiter.acquire('connection-a'); // a's bucket empty

    let aGranted = false;
    const a = limiter.acquire('connection-a').then(() => { aGranted = true; });
    await expect(limiter.acquire('connection-b')).resolves.toBeUndefined();
    expect(aGranted).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    await a;
    expect(aGranted).toBe(true);
  });
});

describe('connectionRateKey', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is stable per credential, distinct across credentials and never the raw credential', () => {
    expect(connectionRateKey('token-a')).toBe(connectionRateKey('token-a'));
    expect(connectionRateKey('token-a')).not.toBe(connectionRateKey('token-b'));
    expect(connectionRateKey('token-a')).not.toContain('token-a');
  });

  // The key is a Redis key name: a plain digest of the credential there would
  // let whoever reads Redis test a guessed credential against it.
  it('is keyed with a subkey of the secret that seals provider tokens, alike in every process', async () => {
    vi.stubEnv('PERSONNUMMER_ENCRYPTION_KEY', 'sealing-secret');
    const subkey = Buffer.from(hkdfSync('sha256', 'sealing-secret', '', 'accounted:provider-rate-window/key', 32));
    const expected = Buffer.from(hkdfSync('sha256', 'token-a', subkey, 'accounted:provider-rate-window', 16)).toString('hex');

    expect(connectionRateKey('token-a')).toBe(expected);
    vi.resetModules();
    const otherProcess = (await import('../rate-limiter')).connectionRateKey;
    expect(otherProcess('token-a')).toBe(expected);

    vi.stubEnv('PERSONNUMMER_ENCRYPTION_KEY', 'another-secret');
    expect(connectionRateKey('token-a')).not.toBe(expected);
  });

  it('keys with a random key of its own in a process without that secret', async () => {
    vi.stubEnv('PERSONNUMMER_ENCRYPTION_KEY', '');
    const key = connectionRateKey('token-a');
    expect(connectionRateKey('token-a')).toBe(key);

    vi.resetModules();
    const otherProcess = (await import('../rate-limiter')).connectionRateKey;
    expect(otherProcess('token-a')).not.toBe(key);
  });
});
