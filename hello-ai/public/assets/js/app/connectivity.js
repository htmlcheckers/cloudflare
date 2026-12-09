/**
 * Pure local-connectivity detector. Browser events and Worker requests are
 * injected, keeping transport and DOM concerns out of the app module.
 */
export class Connectivity {
  constructor({
    getOnLine = () => true,
    addEventListener = null,
    removeEventListener = null,
    onChange = () => {},
    now = () => Date.now(),
    failureThreshold = 2
  } = {}) {
    this.getOnLine = getOnLine;
    this.addEventListener = addEventListener;
    this.removeEventListener = removeEventListener;
    this.onChange = onChange;
    this.now = now;
    this.failureThreshold = Math.max(1, Number(failureThreshold) || 2);
    this.failures = 0;
    this.state = "online";
    this.started = false;
    this.offlineHandler = () => this.#setBrowserOffline();
    this.onlineHandler = () => this.#setBrowserOnline();
  }

  start() {
    if (this.started) return this;
    this.started = true;
    this.addEventListener?.("offline", this.offlineHandler);
    this.addEventListener?.("online", this.onlineHandler);
    if (!this.getOnLine()) this.#setBrowserOffline();
    return this;
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.removeEventListener?.("offline", this.offlineHandler);
    this.removeEventListener?.("online", this.onlineHandler);
  }

  dispose() {
    this.stop();
  }

  get status() {
    return this.state;
  }

  get isOffline() {
    return this.state === "offline";
  }

  get isServerUnreachable() {
    return this.state === "server-unreachable";
  }

  markRequestFailure() {
    this.failures += 1;
    if (!this.getOnLine()) {
      this.#setState("offline", "self-offline");
      return "offline";
    }
    if (this.failures >= this.failureThreshold) {
      this.#setState("offline", "self-offline");
      return "offline";
    }
    return this.state;
  }

  // A 408/429/5xx answer means the Worker is struggling, not that this player is offline.
  // It gets its own state so the banner and the opponent presence are left alone (REVIEW §2.8).
  markServerFailure() {
    this.failures += 1;
    if (!this.getOnLine()) {
      this.#setState("offline", "self-offline");
      return "offline";
    }
    if (this.failures >= this.failureThreshold) this.#setState("server-unreachable", "server-error");
    return this.state;
  }

  markRequestSuccess() {
    this.failures = 0;
    if (this.getOnLine()) this.#setState("online", "online");
  }

  setBrowserOffline() {
    this.failures = 0;
    this.#setState("offline", "self-offline");
  }

  setBrowserOnline() {
    this.failures = 0;
    this.#setState("online", "online");
  }

  #setBrowserOffline() {
    this.setBrowserOffline();
  }

  #setBrowserOnline() {
    this.setBrowserOnline();
  }

  #setState(state, kind) {
    if (this.state === state) return;
    this.state = state;
    this.onChange({ state, kind, failures: this.failures, now: this.now() });
  }
}

export function createConnectivity(options = {}) {
  return new Connectivity(options);
}
