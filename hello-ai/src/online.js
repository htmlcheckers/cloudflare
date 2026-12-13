import { BootstrapStore } from "./bootstrap-store.js";
import { GameRoom } from "./game-room.js";
import { handleGamesRoutes } from "./games.js";
import { getIceServers } from "./ice.js";
import { issueToken, readToken } from "./session-auth.js";
import { limited } from "./rate-limit.js";
import { assertIceCandidates } from "../public/assets/js/net/sdp.js";
import { createCertSigner, fromB64u, peerIdOf, toB64u, CERT_LIFETIME_MS } from "../public/assets/js/net/crypto-suite.js";
import { createSuite } from "../public/assets/js/net/crypto-suite.js";
import { signalAuthText } from "../public/assets/js/net/canon.js";

/**
 * Online multiplayer, server side. Three small jobs, none of which sees moves or chat:
 *   - /api/session   Turnstile check, ephemeral membership certificate, session token
 *   - /api/turn      validated ICE servers from the configured provider
 *   - /api/bootstrap first-link brokering through a few rotating "greeter" peers
 */

const encoder = new TextEncoder();
const MAX_BODY = 128 * 1024;
/** Lobby socket idle timeout (sent as welcome.ttl). A socket silent for this long is closed by the alarm sweep. */
export const SOCKET_TTL_MS = 45000;
/** An anchor slot is live while its last status is this recent (anchors report at least every 30 s). */
const LEASE_MS = 45000;
const ANCHOR_WANTED_HEARTBEAT_MS = 30000;
const signers = new Map();

function corsFor(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const any = allowed.includes("*");
  const sameOrigin = Boolean(origin) && origin === new URL(request.url).origin;
  const ok = any || allowed.includes(origin) || (allowed.length === 0 && sameOrigin);
  return {
    ok,
    headers: {
      ...(any ? { "Access-Control-Allow-Origin": "*" } : ok && origin ? { "Access-Control-Allow-Origin": origin } : {}),
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      Vary: "Origin"
    }
  };
}

const jsonResponse = (cors, body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function readJson(request) {
  const declaredLength = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY) throw new Error("too-large");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY) throw new Error("too-large");
  return text ? JSON.parse(text) : {};
}

async function validKeys(sp, ap) {
  try {
    if (typeof sp !== "string" || typeof ap !== "string" || sp.length !== 87 || ap.length !== 87) return false;
    await crypto.subtle.importKey("raw", fromB64u(sp), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    await crypto.subtle.importKey("raw", fromB64u(ap), { name: "ECDH", namedCurve: "P-256" }, false, []);
    return true;
  } catch {
    return false;
  }
}

async function turnstileOk(env, token, ip, fetchImpl) {
  if (!env.TURNSTILE_SECRET) return true; // not configured (local development)
  if (typeof token !== "string" || token.length > 2048) return false;
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) form.set("remoteip", ip);
  try {
    const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    return Boolean((await res.json()).success);
  } catch {
    return false;
  }
}

async function certSigner(env) {
  const key = env.CERT_SIGNING_KEY;
  if (!key) return null;
  if (!signers.has(key)) {
    let privateJwk;
    try {
      privateJwk = JSON.parse(key);
    } catch {
      return null;
    }
    signers.set(key, await createCertSigner(privateJwk));
  }
  return signers.get(key);
}

/** Validate what the Durable Object is about to store or hand to strangers. */
function checkBootstrapBody(op, body) {
  const id = (v) => typeof v === "string" && v.length > 0 && v.length <= 32;
  const token = (v) => typeof v === "string" && v.length > 0 && v.length <= 64;
  if (op === "greet") {
    if (!Number.isInteger(body.epoch)) return "bad epoch";
    const add = body.add === undefined ? [] : body.add;
    const keep = body.keep === undefined ? [] : body.keep;
    if (!Array.isArray(add) || add.length > 5 || !Array.isArray(keep) || keep.length > 5 || !keep.every(id)) return "bad offers";
    for (const o of add) {
      if (!o || !id(o.id)) return "bad offer id";
      try {
        assertIceCandidates(o.sdp);
      } catch (error) {
        return error.message;
      }
    }
  } else if (op === "answer") {
    if (!token(body.id) || !token(body.claimToken)) return "bad claim";
    try {
      assertIceCandidates(body.answer);
    } catch (error) {
      return error.message;
    }
  }
  return null;
}

export async function handleOnline(request, env, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch.bind(globalThis);
  const now = (deps.now || Date.now)();
  const { ok, headers: cors } = corsFor(request, env);
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const originlessRead = !request.headers.has("Origin") && request.method === "GET" && (
    path === "/api/keys" || path === "/api/games/open" ||
    (path === "/api/games/open/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket")
  );
  if (!ok && !originlessRead) return jsonResponse(cors, { error: "origin" }, 403);

  try {
    if (path === "/api/ws/lobby" && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const stub = env.BOOTSTRAP.get(env.BOOTSTRAP.idFromName(env.SHARD || "main-0"));
      return stub.fetch(new Request("https://bootstrap/ws", request));
    }
    // Room sockets authenticate the seat secret in their hello frame. Browsers
    // cannot attach the session Authorization header to a WebSocket upgrade.
    const roomSocket = /^\/api\/games\/[A-Za-z0-9_-]{8,64}\/ws$/.test(path);
    if (roomSocket && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const handled = await handleGamesRoutes(request, env, {
        path, cors, jsonResponse, limited, readJson, now, session: null
      });
      if (handled) return handled;
    }
    if (path === "/api/games/open/ws" && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const handled = await handleGamesRoutes(request, env, {
        path, cors, jsonResponse, limited, readJson, now, session: null
      });
      if (handled) return handled;
    }
    if (path === "/api/keys" && request.method === "GET") {
      if (!env.CERT_PUBLIC_KEY) return jsonResponse(cors, { error: "unavailable" }, 503);
      try {
        const pub = JSON.parse(env.CERT_PUBLIC_KEY);
        return jsonResponse(cors, { kid: env.CERT_KEY_ID || "1", pub, now });
      } catch {
        return jsonResponse(cors, { error: "unavailable" }, 503);
      }
    }

    if (path === "/api/session" && request.method === "POST") {
      if (await limited(request, env, "session", 10, now)) return jsonResponse(cors, { error: "slow-down" }, 429);
      const body = await readJson(request);
      const ip = request.headers.get("CF-Connecting-IP") || "";
      if (!(await turnstileOk(env, body.turnstileToken, ip, fetchImpl))) return jsonResponse(cors, { error: "turnstile" }, 403);
      if (!(await validKeys(body.sp, body.ap))) return jsonResponse(cors, { error: "bad-keys" }, 400);
      const signer = await certSigner(env);
      if (!signer || !env.SESSION_SECRET) return jsonResponse(cors, { error: "unavailable" }, 503);
      const shard = env.SHARD || "main-0";
      const id = await peerIdOf(body.sp, body.ap);
      const cert = await signer.sign({ v: 1, id, sp: body.sp, ap: body.ap, shard, iat: now, exp: now + CERT_LIFETIME_MS });
      const { token, exp } = await issueToken(env, id, shard, now);
      return jsonResponse(cors, { token, expiresAt: exp, cert, shard, now });
    }

    // everything below needs a session
    const session = await readToken(env, request, now);
    if (!session) return jsonResponse(cors, { error: "unauthorized" }, 401);
    if (await limited(request, env, "api", 240, now, session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);

    if (path === "/api/turn" && request.method === "POST") {
      if (await limited(request, env, "turn", 10, now, session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
      return jsonResponse(cors, await getIceServers(env, { fetch: fetchImpl, now: deps.now || Date.now }));
    }

    const match = /^\/api\/bootstrap\/(join|answer|greet|leave)$/.exec(path);
    if (match && request.method === "POST") {
      const op = match[1];
      const body = await readJson(request);
      const problem = checkBootstrapBody(op, body);
      if (problem) return jsonResponse(cors, { error: "bad-request", detail: problem }, 400);
      const stub = env.BOOTSTRAP.get(env.BOOTSTRAP.idFromName(session.shard));
      const res = await stub.fetch(
        new Request(`https://bootstrap/${op}`, { method: "POST", body: JSON.stringify({ ...body, peerId: session.id }) })
      );
      return jsonResponse(cors, await res.json(), res.status);
    }

    if (path === "/api/games" || path.startsWith("/api/games/")) {
      const handled = await handleGamesRoutes(request, env, { path, cors, jsonResponse, limited, readJson, now, session });
      if (handled) return handled;
    }
    return jsonResponse(cors, { error: "not-found" }, 404);
  } catch (error) {
    if (error instanceof SyntaxError || error.message === "too-large") return jsonResponse(cors, { error: "bad-request" }, 400);
    console.log("online error", error && error.message);
    return jsonResponse(cors, { error: "server" }, 500);
  }
}

export { GameRoom };

/** Durable Object: one per shard; a thin HTTP shell around BootstrapStore (ephemeral by design). */
export class Bootstrap {
  constructor(state, env) {
    this.ctx = state;
    this.env = env || {};
    this.store = new BootstrapStore({ greeters: Number(env && env.GREETERS) || 3 });
  }

  /** Take a new hibernatable socket. It must send hello within the idle TTL or the alarm closes it. */
  async acceptSocket(ws) {
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment({ authenticated: false, seenAt: Date.now() });
    await this.#armIdleAlarm();
  }

  async fetch(request) {
    const op = new URL(request.url).pathname.slice(1);
    if (op === "ws" && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      await this.acceptSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    const body = await request.json();
    let result;
    if (op === "join") result = this.store.join(body);
    else if (op === "answer") result = this.store.answer(body);
    else if (op === "greet") result = this.store.greet(body);
    else if (op === "leave") result = (this.store.leave(body.peerId), { ok: true });
    else return Response.json({ error: "not-found" }, { status: 404 });
    return Response.json(result, { status: result && result.ok === false ? 409 : 200 });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 26000) return ws.close(1009, "message too large");
    let data;
    try { data = JSON.parse(message); } catch { return ws.close(1003, "invalid JSON"); }
    let peer = ws.deserializeAttachment() || { authenticated: false };
    if (!peer.authenticated) {
      if (data.t !== "hello" || data.v !== 1 || typeof data.token !== "string" || typeof data.cert !== "string" || !["joiner", "anchor"].includes(data.role)) return ws.close(1008, "hello required");
      const request = new Request("https://socket.invalid", { headers: { Authorization: `Bearer ${data.token}` } });
      const auth = await readToken(this.env, request);
      if (!auth || auth.shard !== (this.env.SHARD || "main-0")) return ws.close(1008, "unauthorized");
      let verified;
      try {
        const suite = createSuite({ serverPublicJwk: JSON.parse(this.env.CERT_PUBLIC_KEY || "null") });
        verified = await suite.verifyCert(data.cert);
      } catch { return ws.close(1008, "invalid certificate"); }
      if (!verified || verified.id !== auth.id || verified.shard !== auth.shard) return ws.close(1008, "invalid certificate");
      peer = {
        authenticated: true, peerId: auth.id, cert: data.cert, seenAt: Date.now(),
        role: "joiner", degree: Number.isInteger(data.degree) ? data.degree : 0,
        capacity: Number.isInteger(data.capacity) ? Math.max(0, Math.min(12, data.capacity)) : 1,
        windowAt: Date.now(), messages: 0
      };
      ws.serializeAttachment(peer);
      const anchors = this.#liveAnchors(Date.now());
      this.#send(ws, { t: "welcome", shard: auth.shard, population: this.#socketPeers().length, anchorsWanted: Math.max(0, this.#greeters() - anchors.length), ttl: SOCKET_TTL_MS });
      return;
    }

    const now = Date.now();
    if (now - peer.windowAt >= 1000) { peer.windowAt = now; peer.messages = 0; }
    peer.messages++;
    peer.seenAt = now;
    ws.serializeAttachment(peer); // persist the window counter and idle clock
    if (peer.messages > 40) return ws.close(1008, "rate limited");
    if (data.t === "bye") return ws.close(1000, "bye");
    if (data.t === "status") {
      peer.degree = Number.isInteger(data.degree) ? Math.max(0, Math.min(16, data.degree)) : peer.degree;
      peer.capacity = Number.isInteger(data.capacity) ? Math.max(0, Math.min(12, data.capacity)) : peer.capacity;
      if (peer.role === "anchor") peer.leaseAt = now; // renews the slot lease
      ws.serializeAttachment(peer);
      if (peer.role === "anchor") this.#notifyAnchorWanted(now);
      return;
    }
    if (data.t === "volunteer") {
      if (peer.role === "anchor") {
        peer.leaseAt = now;
        ws.serializeAttachment(peer);
        this.#send(ws, { t: "volunteer-accepted" });
        this.#notifyAnchorWanted(now);
        return;
      }
      // expired leases are ignored here, so a stalled anchor frees its slot without an alarm
      if (this.#liveAnchors(now, ws).length >= this.#greeters()) {
        this.#send(ws, { t: "stand-down" });
        return;
      }
      peer.role = "anchor";
      peer.leaseAt = now;
      ws.serializeAttachment(peer);
      this.#send(ws, { t: "volunteer-accepted" });
      this.#notifyAnchorWanted(now);
      return;
    }
    if (data.t === "resign") {
      if (peer.role === "anchor") {
        peer.role = "joiner";
        delete peer.leaseAt;
        ws.serializeAttachment(peer);
        this.#notifyAnchorWanted(now);
      }
      return;
    }
    if (data.t === "join") {
      const want = Number.isInteger(data.want) ? Math.max(1, Math.min(2, data.want)) : 1;
      const anchors = this.#liveAnchors(now, ws)
        .filter((entry) => entry.peer.capacity > 0)
        .sort((a, b) => b.peer.capacity - a.peer.capacity);
      for (const anchor of anchors.slice(0, want)) {
        this.#send(anchor.ws, { t: "sig", envelope: {
          v: 1, t: "sig", id: crypto.randomUUID(), k: "link", step: "req",
          from: peer.peerId, to: anchor.peer.peerId, cid: crypto.randomUUID(), ttl: 0, fc: peer.cert
        } });
      }
      this.#send(ws, { t: "joined", sent: Math.min(want, anchors.length) });
      return;
    }
    if (data.t === "relay") return this.#relaySignal(ws, peer, data.envelope);
    if (data.t === "sig") {
      const env = data.envelope;
      if (!env || env.v !== 1 || env.t !== "sig" || env.k !== "link" || env.from !== peer.peerId ||
          typeof env.to !== "string" || typeof env.cid !== "string" || env.cid.length > 64 || env.ttl !== 0 ||
          !["req", "offer", "answer", "decline"].includes(env.step) ||
          (env.fc !== peer.cert) || (env.box !== undefined && (typeof env.box !== "string" || env.box.length > 24000))) return;
      const target = this.#socketPeers().find((entry) => entry.peer.peerId === env.to && entry.peer.authenticated);
      if (target) this.#send(target.ws, { t: "sig", envelope: env });
    }
  }

  async #relaySignal(ws, peer, env) {
    if (peer.role !== "anchor" || Date.now() - (peer.leaseAt || 0) >= LEASE_MS ||
        !env || env.v !== 1 || env.t !== "sig" || env.k !== "link" ||
        !["req", "offer", "answer", "decline"].includes(env.step) ||
        typeof env.id !== "string" || env.id.length > 64 || typeof env.from !== "string" || env.from.length > 32 ||
        typeof env.to !== "string" || env.to.length > 32 || env.from === env.to ||
        typeof env.cid !== "string" || env.cid.length > 32 || typeof env.fc !== "string" || env.fc.length > 1200 ||
        !Number.isInteger(env.ttl) || env.ttl < 0 || env.ttl > 8 ||
        !Array.isArray(env.path) || env.path.length < 1 || env.path.length > 12 || !env.path.every((id) => typeof id === "string" && id.length > 0 && id.length <= 32) ||
        ((env.step === "offer" || env.step === "answer") && (typeof env.box !== "string" || env.box.length > 24000)) ||
        (env.box !== undefined && (typeof env.box !== "string" || env.box.length > 24000)) ||
        ((env.step === "req" || (env.step === "decline" && env.box === undefined)) && (typeof env.proof !== "string" || env.proof.length > 120))) return;
    const suite = createSuite({ serverPublicJwk: JSON.parse(this.env.CERT_PUBLIC_KEY || "null") });
    const sender = await suite.verifyCert(env.fc);
    if (!sender || sender.id !== env.from || sender.shard !== (this.env.SHARD || "main-0")) return;
    if ((env.step === "req" || (env.step === "decline" && env.box === undefined)) && !(await suite.verify(sender.sp, signalAuthText(env), env.proof))) return;
    const target = this.#socketPeers().find((entry) => entry.peer.peerId === env.to);
    if (target) this.#send(target.ws, { t: "routed-sig", envelope: { ...env, ttl: 0 } });
  }

  webSocketClose(ws, code, reason) {
    const wasAnchor = ws.deserializeAttachment()?.role === "anchor";
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
    else ws.close();
    if (wasAnchor) this.#notifyAnchorWanted(Date.now());
  }

  webSocketError(ws) {
    const wasAnchor = ws.deserializeAttachment()?.role === "anchor";
    ws.close(1011, "socket error");
    if (wasAnchor) this.#notifyAnchorWanted(Date.now());
  }

  /** Idle sweep: close sockets silent for SOCKET_TTL_MS, then wake again at the earliest remaining deadline. */
  async alarm() {
    const now = Date.now();
    let next = null;
    let closedAnchor = false;
    for (const ws of this.ctx.getWebSockets()) {
      const due = (ws.deserializeAttachment()?.seenAt || 0) + SOCKET_TTL_MS;
      if (due <= now) {
        if (ws.deserializeAttachment()?.role === "anchor") closedAnchor = true;
        try { ws.close(1001, "idle"); } catch {}
        continue;
      }
      next = next === null ? due : Math.min(next, due);
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
    if (closedAnchor) this.#notifyAnchorWanted(now);
  }

  async #armIdleAlarm() {
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + SOCKET_TTL_MS);
  }

  #greeters() {
    return Number(this.env.GREETERS) || 3;
  }

  /** Authenticated anchors whose slot lease is still live, optionally excluding one socket. */
  #liveAnchors(now, except = null) {
    return this.#socketPeers().filter((entry) => entry.ws !== except && entry.peer.role === "anchor" && now - (entry.peer.leaseAt || 0) < LEASE_MS);
  }

  #notifyAnchorWanted(now) {
    const anchors = this.#liveAnchors(now);
    const need = this.#greeters() - anchors.length;
    if (need <= 0) return;
    for (const { ws, peer } of anchors) {
      if (peer.wantedNeed === need && now - (peer.wantedAt || 0) < ANCHOR_WANTED_HEARTBEAT_MS) continue;
      peer.wantedNeed = need;
      peer.wantedAt = now;
      ws.serializeAttachment(peer);
      this.#send(ws, { t: "anchor-wanted", need });
    }
  }

  #socketPeers() {
    return this.ctx.getWebSockets().flatMap((ws) => {
      const peer = ws.deserializeAttachment();
      return peer && peer.authenticated ? [{ ws, peer }] : [];
    });
  }

  #send(ws, message) {
    try { ws.send(JSON.stringify(message)); } catch { try { ws.close(); } catch {} }
  }
}
