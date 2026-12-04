/** Small shared helpers: token buckets and a time-bounded "seen" cache. */

export class TokenBucket {
  constructor({ rate, burst, now = Date.now }) {
    this.rate = rate; // tokens per second
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.at = now();
  }

  #refill() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.at) / 1000) * this.rate);
    this.at = t;
  }

  /** Consume `n` tokens if available. */
  take(n = 1) {
    this.#refill();
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }

  /** Milliseconds until `n` tokens are available (0 if now). */
  waitMs(n = 1) {
    this.#refill();
    return this.tokens >= n ? 0 : Math.ceil(((n - this.tokens) / this.rate) * 1000);
  }
}

export class SeenCache {
  constructor({ max = 2000, ttlMs = 120000, now = Date.now } = {}) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.now = now;
    this.map = new Map();
  }

  /** Returns true if `key` was already seen; records it otherwise. */
  seen(key) {
    const t = this.now();
    const at = this.map.get(key);
    if (at !== undefined && t - at < this.ttlMs) return true;
    this.map.delete(key);
    this.map.set(key, t);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return false;
  }
}
