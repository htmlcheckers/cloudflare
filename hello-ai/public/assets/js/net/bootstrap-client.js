/**
 * HTTPS client for the bootstrap plane (session and greeter offers).
 * Implements the `api` interface that OnlineNode expects.
 */
const ICE_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];

export class BootstrapClient {
  constructor({ fetchImpl, base = "", getTurnstileToken = null, turnForMesh = false }) {
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.base = base;
    this.getTurnstileToken = getTurnstileToken;
    this.turnForMesh = turnForMesh;
    this.token = null;
    this.iceEntry = null;
  }

  async #call(path, { method = "POST", body, auth = true } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers,
      body: method === "GET" ? undefined : JSON.stringify(body || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error || `http ${res.status}`);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  /** Public key used to verify membership certificates. */
  async keys() {
    return this.#call("/api/keys", { method: "GET", auth: false });
  }

  async session({ sp, ap }) {
    const turnstileToken = this.getTurnstileToken ? await this.getTurnstileToken() : undefined;
    const data = await this.#call("/api/session", { body: { sp, ap, turnstileToken }, auth: false });
    this.token = data.token;
    this.iceEntry = null;
    return data;
  }

  /** Fetch once per credential lifetime; a failed TURN request falls back to public STUN. */
  async iceServers(kind = "game") {
    if (!this.token) return ICE_SERVERS;
    if (kind === "mesh" && !this.turnForMesh) return ICE_SERVERS;
    if (this.iceEntry && this.iceEntry.until > Date.now()) return this.iceEntry.promise;
    const entry = { until: Infinity, promise: null };
    entry.promise = this.#call("/api/turn").then((data) => {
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
    return this.#call("/api/bootstrap/join");
  }

  answer(body) {
    return this.#call("/api/bootstrap/answer", { body });
  }

  greet(body) {
    return this.#call("/api/bootstrap/greet", { body });
  }

  leave() {
    return this.#call("/api/bootstrap/leave").catch(() => {});
  }
}
