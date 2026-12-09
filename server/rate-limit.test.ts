import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate-limit.ts';

describe('RateLimiter', () => {
  it('allows a burst and then refuses', () => {
    const limiter = new RateLimiter(60, 2);
    expect(limiter.take('client', 0).allowed).toBe(true);
    expect(limiter.take('client', 0).allowed).toBe(true);
    const refused = limiter.take('client', 0);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('refills over time', () => {
    const limiter = new RateLimiter(60, 2);
    expect(limiter.take('client', 0).allowed).toBe(true);
    expect(limiter.take('client', 0).allowed).toBe(true);
    expect(limiter.take('client', 0).allowed).toBe(false);
    expect(limiter.take('client', 1_000).allowed).toBe(true);
  });

  it('keeps buckets separate and resets them', () => {
    const limiter = new RateLimiter(60, 1);
    expect(limiter.take('one', 0).allowed).toBe(true);
    expect(limiter.take('one', 0).allowed).toBe(false);
    expect(limiter.take('two', 0).allowed).toBe(true);
    limiter.reset();
    expect(limiter.take('one', 0).allowed).toBe(true);
  });

  it('estimates a retry delay', () => {
    const limiter = new RateLimiter(60, 1);
    expect(limiter.take('client', 0).allowed).toBe(true);
    const refused = limiter.take('client', 0);
    expect(refused.retryAfterSeconds).toBe(1);
  });
});
