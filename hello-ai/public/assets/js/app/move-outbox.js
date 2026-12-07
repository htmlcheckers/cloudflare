/**
 * Reliable move delivery between the two browsers. A move is sent over the peer
 * channel and resent once if no ack arrives. The server is written only by
 * pushPending(), which runs when the channel is closed, a send fails, or the
 * resend also goes unacknowledged. The scheduler is injected so tests and
 * callers can control retry time.
 */
export class MoveOutbox {
  constructor({
    send,
    push = null,
    pending = () => [],
    delivered = () => {},
    onPending = () => {},
    onConflict = () => {},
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
    this.onConflict = onConflict;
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
    const entry = { ...step, message, resends: 0, cancel: null };
    this.unacked.set(rev, entry);
    try {
      this.send(message);
      this.#armAck(rev);
      return true;
    } catch {
      this.pushPending();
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

  /** The peer reported it holds every move up to rev (hello exchange). */
  acknowledgeThrough(rev) {
    for (const key of [...this.unacked.keys()]) if (key <= rev) this.acknowledge(key);
    if (this.readPending().some((step) => step.rev <= rev)) this.delivered(rev, null, "peer");
  }

  /**
   * Reconnect: resend unacknowledged moves over the peer channel. Never reads or
   * writes the server; only a refused send pushes (through pushPending).
   */
  flush() {
    if (this.closed) return false;
    for (const [rev, entry] of this.unacked) {
      entry.resends = 0;
      try {
        this.send(entry.message);
      } catch {
        this.pushPending();
        return false;
      }
      this.#armAck(rev);
    }
    return true;
  }

  /** Write the queued tail to the server. Called only when P2P delivery has failed. */
  pushPending() {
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
      .catch((error) => {
        // 409 conflict/ahead: the copies differ and only a player's choice can settle it. No retry.
        if (error && error.kind === "conflict") {
          this.onConflict(error);
          return false;
        }
        this.onPending({ count: this.readPending().length, reason: "push-failed" });
        this.#scheduleRetry();
        return false;
      })
      .finally(() => {
        this.pushing = null;
      });
    return this.pushing;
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
    if (!entry) return;
    if (entry.cancel) entry.cancel();
    entry.cancel = this.schedule(this.ackMs, () => {
      entry.cancel = null;
      if (this.closed || this.unacked.get(rev) !== entry) return;
      if (entry.resends === 0) {
        entry.resends = 1;
        try {
          this.send(entry.message);
          this.#armAck(rev);
          return;
        } catch {
          // The channel refused the resend: fall through to the server.
        }
      }
      this.pushPending();
    });
  }

  #clearRetryIfIdle() {
    if (this.unacked.size || this.readPending().length || !this.retryCancel) return;
    this.retryCancel();
    this.retryCancel = null;
    this.retryIndex = 0;
  }

  #scheduleRetry() {
    if (this.closed || this.retryCancel || typeof this.push !== "function") return;
    const delay = this.retryMs[Math.min(this.retryIndex, this.retryMs.length - 1)];
    this.retryIndex += 1;
    this.retryCancel = this.schedule(delay, () => {
      this.retryCancel = null;
      this.pushPending();
    });
  }
}
