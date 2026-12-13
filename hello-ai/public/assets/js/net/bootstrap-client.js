/**
 * HTTPS client for the bootstrap plane (session and greeter offers).
 * Implements the `api` interface that OnlineNode expects.
 */
const ICE_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];

export class BootstrapClient {
  constructor({ fetchImpl, base = "", wsBase = "", getTurnstileToken = null, turnForMesh = false, now = Date.now }) {
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.base = base;
    this.wsBase = wsBase;
    this.getTurnstileToken = getTurnstileToken;
    this.turnForMesh = turnForMesh;
    this.localNow = now;
    this.serverOffset = 0;
    this.token = null;
    this.expiresAt = 0;
    this.keysUsed = null;
    this.refreshing = null;
    this.iceEntry = null;
  }

  now() {
    return this.localNow() + this.serverOffset;
  }

  async request(path, { method = "POST", body, auth = true, timeoutMs = 10000, keepalive = false, _retried = false } = {}) {
    if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("path must be an absolute URL path");
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError("timeoutMs must be a non-negative number");
    if (auth && this.token && path !== "/api/session" && this.expiresAt && this.expiresAt - this.now() < 60_000) {
      await this.#refresh();
    }
    const headers = { "Content-Type": "application/json" };
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    const controller = timeoutMs > 0 && typeof globalThis.AbortController === "function" ? new globalThis.AbortController() : null;
    if (timeoutMs > 0 && !controller) throw new Error("AbortController is unavailable");
    const requestStartedAt = this.localNow();
    const init = {
      method,
      headers,
      body: method === "GET" ? undefined : JSON.stringify(body || {})
    };
    if (keepalive) init.keepalive = true;
    if (controller) init.signal = controller.signal;
    let timedOut = false;
    const timer = controller
      ? globalThis.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
    try {
      const res = await this.fetchImpl(`${this.base}${path}`, init);
      let data;
      try {
        data = await res.json();
      } catch (error) {
        if (res.ok) {
          const invalid = new Error("Invalid JSON response");
          invalid.status = res.status;
          invalid.code = "invalid-response";
          throw invalid;
        }
        data = {};
      }
      if (res.ok && Number.isFinite(data && data.now)) {
        const requestFinishedAt = this.localNow();
        const midpoint = requestStartedAt + (requestFinishedAt - requestStartedAt) / 2;
        this.serverOffset = data.now - midpoint;
      }
      if (res.status === 401 && auth && !_retried && this.keysUsed) {
        await this.#refresh();
        return this.request(path, { method, body, auth, timeoutMs, keepalive, _retried: true });
      }
      if (!res.ok) {
        const code = data && typeof data.error === "string" ? data.error : `http ${res.status}`;
        const error = new Error(code);
        error.status = res.status;
        error.code = code;
        error.data = data;
        throw error;
      }
      return data;
    } catch (error) {
      if (timedOut) {
        const timeout = new Error(`Request timed out after ${timeoutMs} ms`);
        timeout.name = "AbortError";
        timeout.code = "timeout";
        throw timeout;
      }
      throw error;
    } finally {
      if (timer !== null) globalThis.clearTimeout(timer);
    }
  }

  /** Public key used to verify membership certificates. */
  async keys() {
    return this.request("/api/keys", { method: "GET", auth: false });
  }

  async session({ sp, ap }) {
    const turnstileToken = this.getTurnstileToken ? await this.getTurnstileToken() : undefined;
    const data = await this.request("/api/session", { body: { sp, ap, turnstileToken }, auth: false });
    this.keysUsed = { sp, ap };
    this.token = data.token;
    this.expiresAt = Number.isFinite(data.expiresAt) ? data.expiresAt : 0;
    this.iceEntry = null;
    return data;
  }

  async freshToken() {
    if (this.keysUsed && this.expiresAt && this.expiresAt - this.now() < 60_000) await this.#refresh();
    return this.token;
  }

  async #refresh() {
    if (!this.keysUsed) return;
    if (!this.refreshing) {
      this.refreshing = this.session(this.keysUsed).finally(() => { this.refreshing = null; });
    }
    await this.refreshing;
  }

  /** Fetch once per credential lifetime; a failed TURN request falls back to public STUN. */
  async iceServers(kind = "game") {
    if (!this.token) return ICE_SERVERS;
    if (kind === "mesh" && !this.turnForMesh) return ICE_SERVERS;
    if (this.iceEntry && this.iceEntry.until > Date.now()) return this.iceEntry.promise;
    const entry = { until: Infinity, promise: null };
    entry.promise = this.request("/api/turn").then((data) => {
      if (!Array.isArray(data.iceServers) || !data.iceServers.length || !data.iceServers.every((server) => server && (typeof server.urls === "string" || Array.isArray(server.urls)))) {
        throw new Error("bad ICE servers");
      }
      const ttl = Number.isFinite(data.ttl) && data.ttl > 0 ? data.ttl : 3600;
      entry.until = Date.now() + ttl * 500;
      return data.iceServers;
    }).catch(() => {
      entry.until = Date.now() + 30000;
      return ICE_SERVERS;
    });
    this.iceEntry = entry;
    return entry.promise;
  }

  join() {
    return this.request("/api/bootstrap/join");
  }

  answer(body) {
    return this.request("/api/bootstrap/answer", { body });
  }

  greet(body) {
    return this.request("/api/bootstrap/greet", { body });
  }

  leave() {
    return this.request("/api/bootstrap/leave").catch(() => {});
  }

  websocketUrl(path) {
    const base = this.base || this.wsBase || globalThis.location?.href;
    if (!base) throw new Error("websocket-origin-unavailable");
    const url = new URL(path, base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.href;
  }
}
