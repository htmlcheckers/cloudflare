/**
 * Reliable move delivery over an unreliable lifetime: wait for a peer ack, then
 * push the queued tail through the configured server adapter. The scheduler is
 * injected so tests and callers can control retry time.
 */
export class MoveOutbox {
  constructor({
    send,
    push = null,
    pending = () => [],
    delivered = () => {},
    onPending = () => {},
    schedule = (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    ackMs = 3000,
    retryMs = [2000, 5000, 15000, 30000, 60000]
  } = {}) {
    if (typeof send !== "function") throw new TypeError("send is required");
    if (typeof schedule !== "function") throw new TypeError("schedule is required");
    this.send = send;
    this.push = push;
    this.readPending = pending;
    this.delivered = delivered;
    this.onPending = onPending;
    this.schedule = schedule;
    this.ackMs = ackMs;
    this.retryMs = retryMs;
    this.unacked = new Map();
    this.retryIndex = 0;
    this.retryCancel = null;
    this.pushing = null;
    this.closed = false;
  }

  sendMove(step, message) {
    if (this.closed) return false;
    const rev = step.rev;
    if (!Number.isInteger(rev) || rev < 1) throw new TypeError("step.rev must be positive");
    const entry = { ...step };
    this.unacked.set(rev, entry);
    try {
      this.send(message);
      this.#armAck(rev);
      return true;
    } catch {
      this.#fallback();
      return false;
    }
  }

  acknowledge(rev) {
    const entry = this.unacked.get(rev);
    if (!entry) return false;
    if (entry.cancel) entry.cancel();
    this.unacked.delete(rev);
    this.delivered(rev, null, "peer");
    this.#clearRetryIfIdle();
    return true;
  }

  /** Try queued local moves now, usually after network connectivity returns. */
  flush() {
    return this.#fallback();
  }

  close() {
    this.closed = true;
    for (const entry of this.unacked.values()) if (entry.cancel) entry.cancel();
    this.unacked.clear();
    if (this.retryCancel) this.retryCancel();
    this.retryCancel = null;
  }

  #armAck(rev) {
    const entry = this.unacked.get(rev);
    if (!entry || entry.cancel) return;
    entry.cancel = this.schedule(this.ackMs, () => {
      entry.cancel = null;
      if (this.unacked.has(rev)) this.#fallback();
    });
  }

  #clearRetryIfIdle() {
    if (this.unacked.size || this.readPending().length || !this.retryCancel) return;
    this.retryCancel();
    this.retryCancel = null;
    this.retryIndex = 0;
  }

  #fallback() {
    if (this.closed) return Promise.resolve(false);
    const steps = this.readPending();
    if (!steps.length || typeof this.push !== "function") {
      if (steps.length) this.onPending({ count: steps.length, reason: "server-unavailable" });
      return Promise.resolve(false);
    }
    if (this.pushing) return this.pushing;
    const ordered = steps.slice().sort((a, b) => a.rev - b.rev);
    const throughRev = ordered[ordered.length - 1].rev;
    this.pushing = Promise.resolve()
      .then(() => this.push(ordered))
      .then((result) => {
        if (result === false) throw new Error("server rejected move push");
        this.delivered(throughRev, result, "server");
        for (const [rev, entry] of this.unacked) {
          if (rev <= throughRev) {
            if (entry.cancel) entry.cancel();
            this.unacked.delete(rev);
          }
        }
        this.retryIndex = 0;
        this.#clearRetryIfIdle();
        return true;
      })
      .catch(() => {
        this.onPending({ count: this.readPending().length, reason: "push-failed" });
        this.#scheduleRetry();
        return false;
      })
      .finally(() => {
        this.pushing = null;
      });
    return this.pushing;
  }

  #scheduleRetry() {
    if (this.closed || this.retryCancel || typeof this.push !== "function") return;
    const delay = this.retryMs[Math.min(this.retryIndex, this.retryMs.length - 1)];
    this.retryIndex += 1;
    this.retryCancel = this.schedule(delay, () => {
      this.retryCancel = null;
      this.#fallback();
    });
  }
}
