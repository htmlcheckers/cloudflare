import { sha256Bytes, toB64u } from "./crypto-suite.js";

/**
 * Client for the /api/games routes (GameRoom Durable Object). All network I/O goes
 * through BootstrapClient.request(), which owns the session token.
 *
 * Every failure is a GamesError with `kind`:
 *   transient  network, timeout, 408/429/5xx   -> retry later with backoff
 *   auth       401 (session expired)           -> retried once if `refreshSession` is given
 *   conflict   409 conflict / ahead            -> do not retry; reconcile with `error.data` ({ rev, tail })
 *   terminal   everything else (403, 404, 409 taken/exists/game-over/waiting, 422, 400, 413)
 * Bad local arguments throw TypeError before any request is made.
 */

const GAME_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const MAX_PUSH_STEPS = 200; // server limit per push
export const MAX_REPLACE_STEPS = 1000; // full-log replacement limit
export const MAX_SUMMARY = 10; // server limit per summary request

export function errorKind(status, code) {
  if (!status) return "transient";
  if (status === 401) return "auth";
  if (status === 408 || status === 429 || status >= 500) return "transient";
  if (status === 409 && (code === "conflict" || code === "ahead")) return "conflict";
  return "terminal";
}

export class GamesError extends Error {
  constructor(message, { status = 0, code = "", kind = "transient", data = null } = {}) {
    super(message);
    this.name = "GamesError";
    this.status = status;
    this.code = code;
    this.kind = kind;
    this.data = data;
  }
}

/** True when the same request may succeed later without any change. */
export const isRetryable = (error) => error instanceof GamesError && (error.kind === "transient" || error.kind === "auth");

function toGamesError(error) {
  if (error instanceof GamesError) return error;
  const status = Number(error && error.status) || 0;
  const data = (error && error.data) || null;
  const aborted = error && error.name === "AbortError";
  const code = aborted ? "timeout" : (data && data.error) || (error && error.code) || (error && error.message) || "network";
  return new GamesError(String(code), { status, code: String(code), kind: errorKind(status, code), data });
}

/** Hash stored by the server for an invite secret (the server never sees it again in clear after join). */
export async function inviteSecretHash(secret) {
  if (typeof secret !== "string" || !secret) throw new TypeError("invite secret is required");
  return toB64u(await sha256Bytes(secret));
}

function gameId(id) {
  if (typeof id !== "string" || !GAME_ID.test(id)) throw new TypeError("Invalid game id");
  return id;
}

function seatProof({ seat, secret }) {
  if (seat !== "white" && seat !== "black") throw new TypeError("seat must be white or black");
  if (typeof secret !== "string" || secret.length < 16 || secret.length > 256) throw new TypeError("secret must be 16 to 256 characters");
  return { seat, secret };
}

function validSeatInput(seat, name) {
  if (!seat || typeof seat !== "object" || Array.isArray(seat)) throw new TypeError(`${name} seat must be an object`);
  const hasSecret = typeof seat.secret === "string" && seat.secret.length >= 16 && seat.secret.length <= 256;
  const hasSecretHash = typeof seat.secretHash === "string" && seat.secretHash.length >= 16;
  if (!hasSecret && !hasSecretHash) throw new TypeError(`${name} seat needs a secret or secretHash`);
  if (seat.name !== undefined && typeof seat.name !== "string") throw new TypeError(`${name} seat name must be a string`);
  if (seat.cert !== undefined && (typeof seat.cert !== "string" || seat.cert.length > 1200)) throw new TypeError(`${name} seat cert is invalid`);
}

function cleanSteps(steps, max = MAX_PUSH_STEPS) {
  if (!Array.isArray(steps) || steps.length > max) throw new TypeError(`steps must be an array of at most ${max}`);
  return steps.map((step) => {
    if (!step || !Number.isInteger(step.from) || !Number.isInteger(step.to)) throw new TypeError("Invalid step");
    return { from: step.from, to: step.to, mac: typeof step.mac === "string" ? step.mac : "" };
  });
}

function revision(value, name) {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`);
  return value;
}

export class GamesClient {
  /**
   * @param {{client: {request: Function, token: string|null}, refreshSession?: () => Promise<void>, timeoutMs?: number}} options
   *   `refreshSession` re-creates the session (new token) after a 401; concurrent calls share one refresh.
   */
  constructor({ client, refreshSession = null, timeoutMs = 10000 }) {
    if (!client || typeof client.request !== "function") throw new TypeError("client.request is required");
    if (refreshSession !== null && typeof refreshSession !== "function") throw new TypeError("refreshSession must be a function");
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError("timeoutMs must be a non-negative number");
    this.client = client;
    this.refreshSession = refreshSession;
    this.timeoutMs = timeoutMs;
    this.refreshing = null;
  }

  async #refresh() {
    this.refreshing ||= Promise.resolve()
      .then(() => this.refreshSession())
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  async #send(path, body, retryAuth = true, method = "POST") {
    try {
      return await this.client.request(path, { method, body, timeoutMs: this.timeoutMs });
    } catch (error) {
      const wrapped = toGamesError(error);
      if (wrapped.kind !== "auth" || !retryAuth || !this.refreshSession) throw wrapped;
      try {
        await this.#refresh();
      } catch (refreshError) {
        throw toGamesError(refreshError);
      }
      return this.#send(path, body, false, method);
    }
  }

  /**
   * Create a room. Match: both seats with a secret or secret hash. Invite: one seat plus `inviteSecretHash`.
   * Idempotent by id. @returns {Promise<{id: string}>}
   */
  create({ id, ruleset, mode = "live", seats, inviteSecretHash: hash, inviteSecret, listed = false, moveTimeoutMs, abandonAfterMs }) {
    gameId(id);
    if (ruleset !== "british" && ruleset !== "international") throw new TypeError("Invalid ruleset");
    if (mode !== "live" && mode !== "async") throw new TypeError("Invalid game mode");
    if (!seats || typeof seats !== "object" || Array.isArray(seats)) throw new TypeError("seats are required");
    const colors = Object.keys(seats);
    if (!colors.length || colors.some((color) => color !== "white" && color !== "black")) throw new TypeError("seats must contain white and/or black");
    for (const color of colors) validSeatInput(seats[color], color);
    if (hash !== undefined && (typeof hash !== "string" || hash.length < 16)) throw new TypeError("inviteSecretHash is invalid");
    if (colors.length === 1 && hash === undefined) throw new TypeError("inviteSecretHash is required for an invite game");
    if (colors.length === 2 && !colors.some((color) => typeof seats[color].secret === "string")) {
      throw new TypeError("A match needs at least one seat secret");
    }
    if (moveTimeoutMs !== undefined && moveTimeoutMs !== null && moveTimeoutMs !== 0 && (!Number.isFinite(moveTimeoutMs) || moveTimeoutMs < 0)) {
      throw new TypeError("moveTimeoutMs must be non-negative");
    }
    if (abandonAfterMs !== undefined && (!Number.isFinite(abandonAfterMs) || abandonAfterMs <= 0)) {
      throw new TypeError("abandonAfterMs must be positive");
    }
    const body = { id, ruleset, mode, seats };
    if (hash !== undefined) body.inviteSecretHash = hash;
    // A public invite is listed on the server index; its claim (the invite secret) is only sent then.
    if (listed === true) {
      if (typeof inviteSecret !== "string" || !inviteSecret) throw new TypeError("A listed invite needs inviteSecret");
      body.listed = true;
      body.inviteSecret = inviteSecret;
    }
    if (moveTimeoutMs !== undefined) body.moveTimeoutMs = moveTimeoutMs;
    if (abandonAfterMs !== undefined) body.abandonAfterMs = abandonAfterMs;
    return this.#send("/api/games", body);
  }

  /** Take the open seat. First caller wins; the other gets a terminal `taken`. @returns {Promise<{seat, game}>} */
  join(id, { inviteSecret, seatSecret, name, cert }) {
    gameId(id);
    if (typeof inviteSecret !== "string" || !inviteSecret) throw new TypeError("inviteSecret is required");
    if (typeof seatSecret !== "string" || seatSecret.length < 16 || seatSecret.length > 256) throw new TypeError("seatSecret must be 16 to 256 characters");
    if (name !== undefined && typeof name !== "string") throw new TypeError("name must be a string");
    if (cert !== undefined && (typeof cert !== "string" || cert.length > 1200)) throw new TypeError("cert is invalid");
    const body = { inviteSecret, seatSecret, name };
    if (cert !== undefined) body.cert = cert;
    return this.#send(`/api/games/${id}/join`, body);
  }

  /**
   * Store a complete signed game snapshot. Revisions are client-reconciled; the
   * room replaces its saved log. 200 -> { rev, notation, status, result }.
   */
  push(id, { seat, secret, baseRev, steps, replace = false, status, result }) {
    gameId(id);
    const body = {
      ...seatProof({ seat, secret }),
      baseRev: revision(baseRev, "baseRev"),
      steps: cleanSteps(steps, replace ? MAX_REPLACE_STEPS : MAX_PUSH_STEPS)
    };
    if (replace === true) body.replace = true;
    if (status === "playing" || status === "over") body.status = status;
    if (result !== undefined) body.result = result;
    return this.#send(`/api/games/${id}/push`, body);
  }

  /** Poll and heartbeat. @returns {Promise<{rev, notation, status, result, tail, peer, signals, ...}>} */
  sync(id, { seat, secret, haveRev = 0, signalSince = 0, presence, confirmSync = false }) {
    gameId(id);
    const body = { ...seatProof({ seat, secret }), haveRev: revision(haveRev, "haveRev"), signalSince: revision(signalSince, "signalSince") };
    if (presence !== undefined) {
      if (!presence || typeof presence !== "object" || Array.isArray(presence)) throw new TypeError("presence must be an object");
      if (presence.cert !== undefined && (typeof presence.cert !== "string" || presence.cert.length > 1200)) throw new TypeError("presence cert is invalid");
      body.presence = presence;
    }
    if (confirmSync === true) body.confirmSync = true;
    return this.#send(`/api/games/${id}/sync`, body);
  }

  /** Store an end-to-end encrypted signal for the other seat. @returns {Promise<{n: number}>} */
  signal(id, { seat, secret, enc }) {
    gameId(id);
    if (typeof enc !== "string" || !enc || enc.length > 16384) throw new TypeError("enc must be a non-empty string of at most 16384 characters");
    return this.#send(`/api/games/${id}/signal`, { ...seatProof({ seat, secret }), enc });
  }

  /** type: "resign" | "draw" (action: offer|accept|decline) | "claim-abandon". */
  event(id, { seat, secret, type, action }) {
    gameId(id);
    if (!["resign", "draw", "claim-abandon"].includes(type)) throw new TypeError("Invalid game event type");
    if (type === "draw" && !["offer", "accept", "decline"].includes(action)) throw new TypeError("Invalid draw action");
    if (type !== "draw" && action !== undefined) throw new TypeError("action is only valid for draw events");
    const body = { ...seatProof({ seat, secret }), type };
    if (action !== undefined) body.action = action;
    return this.#send(`/api/games/${id}/event`, body);
  }

  /**
   * Tell the server this seat has seen the final result. When both seats confirm, the room is deleted.
   * @returns {Promise<{deleted: boolean, peerConfirmed: boolean}>}
   */
  confirm(id, { seat, secret }) {
    gameId(id);
    return this.#send(`/api/games/${id}/confirm`, seatProof({ seat, secret }));
  }

  /** Creator only: delete a waiting invite that nobody joined and no move was played. 409 `not-cancellable` once it started. */
  cancel(id, { seat, secret }) {
    gameId(id);
    return this.#send(`/api/games/${id}/cancel`, seatProof({ seat, secret }));
  }

  /** Open public invites, as the server index lists them. @returns {Promise<Array<{id, name, ruleset, color, claim, createdAt}>>} */
  async openGames() {
    const list = await this.#send("/api/games/open", undefined, true, "GET");
    return Array.isArray(list) ? list : [];
  }

  /** Subscribe to the open-game index. REST remains the caller's fallback while this reconnects. */
  watchOpenGames({ onListings = () => {}, onState = () => {}, WebSocketCtor = globalThis.WebSocket } = {}) {
    let stopped = false;
    let socket = null;
    let reconnectTimer = null;
    let helloTimer = null;
    let retryMs = 1000;
    let connected = false;
    let generation = 0;

    const setConnected = (value, notify = true) => {
      const next = Boolean(value);
      if (connected === next) return;
      connected = next;
      if (notify) onState(connected);
    };

    const scheduleReconnect = () => {
      setConnected(false);
      if (stopped || reconnectTimer !== null) return;
      const delay = retryMs;
      retryMs = Math.min(30000, retryMs * 2);
      reconnectTimer = globalThis.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const connect = async () => {
      if (stopped) return;
      const current = ++generation;
      if (typeof WebSocketCtor !== "function" || typeof this.client.websocketUrl !== "function") {
        setConnected(false);
        return;
      }
      let token;
      try {
        token = this.client.freshToken ? await this.client.freshToken() : this.client.token;
      } catch {
        scheduleReconnect();
        return;
      }
      if (stopped || current !== generation) return;
      if (typeof token !== "string" || !token) {
        scheduleReconnect();
        return;
      }

      let ws;
      try {
        ws = new WebSocketCtor(this.client.websocketUrl("/api/games/open/ws"));
      } catch {
        scheduleReconnect();
        return;
      }
      socket = ws;
      let receivedSnapshot = false;
      const fail = () => {
        if (helloTimer !== null) globalThis.clearTimeout(helloTimer);
        helloTimer = null;
        if (socket !== ws) return;
        socket = null;
        try { ws.close(); } catch {}
        scheduleReconnect();
      };
      helloTimer = globalThis.setTimeout(() => {
        if (!receivedSnapshot && socket === ws) fail();
      }, 10000);
      ws.addEventListener("open", () => {
        if (stopped || socket !== ws) return;
        try { ws.send(JSON.stringify({ t: "hello", v: 1, token })); }
        catch { fail(); }
      }, { once: true });
      ws.addEventListener("message", (event) => {
        let message;
        try { message = JSON.parse(typeof event.data === "string" ? event.data : ""); }
        catch { return; }
        if (message.t !== "snapshot" || !Array.isArray(message.listings)) return;
        receivedSnapshot = true;
        if (helloTimer !== null) globalThis.clearTimeout(helloTimer);
        helloTimer = null;
        retryMs = 1000;
        setConnected(true);
        onListings(message.listings);
      });
      ws.addEventListener("error", fail);
      ws.addEventListener("close", fail);
    };

    connect();
    return {
      close: () => {
        if (stopped) return;
        stopped = true;
        generation++;
        if (reconnectTimer !== null) globalThis.clearTimeout(reconnectTimer);
        reconnectTimer = null;
        if (helloTimer !== null) globalThis.clearTimeout(helloTimer);
        helloTimer = null;
        setConnected(false, false);
        const ws = socket;
        socket = null;
        if (ws) {
          try { if (ws.readyState === 1) ws.send(JSON.stringify({ t: "bye" })); } catch {}
          try { ws.close(1000, "done"); } catch {}
        }
      }
    };
  }

  /** Summaries for the lobby list, in input order (batched by 10). Unknown games come back as { found: false }. */
  async summary(games) {
    if (!Array.isArray(games)) throw new TypeError("games must be an array");
    const list = games.map((game) => ({ id: gameId(game && game.id), ...seatProof(game || {}) }));
    const out = [];
    for (let i = 0; i < list.length; i += MAX_SUMMARY) {
      out.push(...(await this.#send("/api/games/summary", { games: list.slice(i, i + MAX_SUMMARY) })));
    }
    return out;
  }

  /**
   * Best-effort push while the page is closing (keepalive request). Never throws,
   * never retries, never refreshes the session. Resolves true only if the server answered 2xx.
   */
  pushOnLeave(id, { seat, secret, baseRev, steps, replace = false, status, result }) {
    try {
      gameId(id);
      const cleaned = cleanSteps(steps, replace ? MAX_REPLACE_STEPS : MAX_PUSH_STEPS);
      if (cleaned.length === 0 || !this.client.token) return Promise.resolve(false);
      const body = { ...seatProof({ seat, secret }), baseRev: revision(baseRev, "baseRev"), steps: cleaned };
      if (replace === true) body.replace = true;
      if (status === "playing" || status === "over") body.status = status;
      if (result !== undefined) body.result = result;
      return this.client.request(`/api/games/${id}/push`, { body, keepalive: true }).then(
        () => true,
        () => false
      );
    } catch {
      return Promise.resolve(false);
    }
  }
}
