export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** In-memory token bucket. One container, one process: no shared state is needed. */
export class RateLimiter {
  readonly #capacity: number;
  readonly #refillPerMillisecond: number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(perMinute: number, burst: number) {
    if (!Number.isFinite(perMinute) || perMinute <= 0) {
      throw new RangeError('perMinute must be a positive number.');
    }
    if (!Number.isFinite(burst) || burst <= 0) {
      throw new RangeError('burst must be a positive number.');
    }
    this.#capacity = burst;
    this.#refillPerMillisecond = perMinute / 60_000;
  }

  take(key: string, now = Date.now()): RateLimitResult {
    const existing = this.#buckets.get(key);
    const bucket: Bucket = existing ?? { tokens: this.#capacity, updatedAt: now };
    if (existing !== undefined) {
      const elapsed = Math.max(0, now - existing.updatedAt);
      bucket.tokens = Math.min(
        this.#capacity,
        existing.tokens + elapsed * this.#refillPerMillisecond,
      );
      bucket.updatedAt = now;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.#buckets.set(key, bucket);
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSeconds: 0,
      };
    }

    const missing = 1 - bucket.tokens;
    const retryAfterSeconds = Math.max(1, Math.ceil(missing / this.#refillPerMillisecond / 1000));
    this.#buckets.set(key, bucket);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
    };
  }

  reset(): void {
    this.#buckets.clear();
  }
}
