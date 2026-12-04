/**
 * HTTPS client for the bootstrap plane (session, TURN credentials, greeter
 * offers). Implements the `api` interface that OnlineNode expects.
 */
export class BootstrapClient {
  constructor({ fetchImpl, base = "", getTurnstileToken = null, now = Date.now }) {
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.base = base;
    this.getTurnstileToken = getTurnstileToken;
    this.now = now;
    this.token = null;
    this.ice = null; // { iceServers, until }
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
    this.ice = null;
    return data;
  }

  /** ICE servers (cached: one credential serves every link for its lifetime). */
  async iceServers() {
    if (this.ice && this.ice.until > this.now()) return this.ice.iceServers;
    const data = await this.#call("/api/turn");
    this.ice = { iceServers: data.iceServers, until: this.now() + Math.min(data.ttl || 3600, 86400) * 1000 * 0.8 };
    return this.ice.iceServers;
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
