import { BootstrapStore } from "./bootstrap-store.js";
import { assertIceCandidates } from "../public/assets/js/net/sdp.js";
import { createCertSigner, fromB64u, peerIdOf, toB64u, CERT_LIFETIME_MS } from "../public/assets/js/net/crypto-suite.js";

/**
 * Online multiplayer, server side. Three small jobs, none of which sees moves or chat:
 *   - /api/session   Turnstile check, ephemeral membership certificate, session token
 *   - /api/turn      short-lived Cloudflare TURN credentials
 *   - /api/bootstrap first-link brokering through a few rotating "greeter" peers
 */

const encoder = new TextEncoder();
const SESSION_TTL_MS = 3600 * 1000;
const MAX_BODY = 48 * 1024;
const hits = new Map(); // best-effort limiter per isolate; use the RATE_LIMITER binding in production
const signers = new Map();

function corsFor(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const any = allowed.length === 0 || allowed.includes("*");
  const ok = any || allowed.includes(origin);
  return {
    ok,
    headers: {
      "Access-Control-Allow-Origin": any ? "*" : ok ? origin : allowed[0],
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      Vary: "Origin"
    }
  };
}

const jsonResponse = (cors, body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function limited(request, env, bucket, perMinute, now) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === "function") {
    const { success } = await env.RATE_LIMITER.limit({ key: `${bucket}:${ip}` });
    return !success;
  }
  const key = `${bucket}:${ip}`;
  const recent = (hits.get(key) || []).filter((t) => now - t < 60000);
  if (recent.length >= perMinute) return true;
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return toB64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text))));
}

async function issueToken(env, id, shard, now) {
  const exp = now + SESSION_TTL_MS;
  const body = `${id}.${shard}.${exp}`;
  return { token: `${body}.${await hmac(env.SESSION_SECRET, body)}`, exp };
}

async function readToken(env, request, now) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const parts = token.split(".");
  if (parts.length !== 4 || !env.SESSION_SECRET) return null;
  const [id, shard, exp, sig] = parts;
  if (Number(exp) <= now || (await hmac(env.SESSION_SECRET, `${id}.${shard}.${exp}`)) !== sig) return null;
  return { id, shard };
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error("too-large");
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
  const originlessKeyRead = !request.headers.has("Origin") && request.method === "GET" && path === "/api/keys";
  if (!ok && !originlessKeyRead) return jsonResponse(cors, { error: "origin" }, 403);

  try {
    if (path === "/api/keys" && request.method === "GET") {
      if (!env.CERT_PUBLIC_KEY) return jsonResponse(cors, { error: "unavailable" }, 503);
      try {
        const pub = JSON.parse(env.CERT_PUBLIC_KEY);
        return jsonResponse(cors, { kid: env.CERT_KEY_ID || "1", pub });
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
      return jsonResponse(cors, { token, expiresAt: exp, cert, shard });
    }

    // everything below needs a session
    const session = await readToken(env, request, now);
    if (!session) return jsonResponse(cors, { error: "unauthorized" }, 401);
    if (await limited(request, env, "api", 240, now)) return jsonResponse(cors, { error: "slow-down" }, 429);

    if (path === "/api/turn" && request.method === "POST") {
      if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return jsonResponse(cors, { error: "turn-unavailable" }, 503);
      const res = await fetchImpl(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ttl: 86400 })
        }
      );
      if (!res.ok) return jsonResponse(cors, { error: "upstream" }, 502);
      const data = await res.json();
      return jsonResponse(cors, { iceServers: data.iceServers || [], ttl: 86400 });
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
    return jsonResponse(cors, { error: "not-found" }, 404);
  } catch (error) {
    if (error instanceof SyntaxError || error.message === "too-large") return jsonResponse(cors, { error: "bad-request" }, 400);
    console.log("online error", error && error.message);
    return jsonResponse(cors, { error: "server" }, 500);
  }
}

/** Durable Object: one per shard; a thin HTTP shell around BootstrapStore (ephemeral by design). */
export class Bootstrap {
  constructor(state, env) {
    this.store = new BootstrapStore({ greeters: Number(env && env.GREETERS) || 3 });
  }

  async fetch(request) {
    const op = new URL(request.url).pathname.slice(1);
    const body = await request.json();
    let result;
    if (op === "join") result = this.store.join(body);
    else if (op === "answer") result = this.store.answer(body);
    else if (op === "greet") result = this.store.greet(body);
    else if (op === "leave") result = (this.store.leave(body.peerId), { ok: true });
    else return Response.json({ error: "not-found" }, { status: 404 });
    return Response.json(result, { status: result && result.ok === false ? 409 : 200 });
  }
}
