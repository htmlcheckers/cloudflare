/**
 * HTTPS client for the bootstrap plane (session and greeter offers).
 * Implements the `api` interface that OnlineNode expects.
 */
const ICE_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];

export class BootstrapClient {
  constructor({ fetchImpl, base = "", getTurnstileToken = null }) {
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.base = base;
    this.getTurnstileToken = getTurnstileToken;
    this.token = null;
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
    return data;
  }

  /** Public STUN only: peer-to-peer ICE does not require the TURN API. */
  async iceServers() {
    return ICE_SERVERS;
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
