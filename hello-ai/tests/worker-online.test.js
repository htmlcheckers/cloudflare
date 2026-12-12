import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, workerFetch, clientFor } from "./helpers/worker-env.js";
import { createSuite } from "../public/assets/js/net/crypto-suite.js";
import { BootstrapClient } from "../public/assets/js/net/bootstrap-client.js";

const RELAY = "a=candidate:1 1 udp 41885439 198.51.100.7 50000 typ relay raddr 0.0.0.0 rport 0 generation 0";
const HOST = "a=candidate:2 1 udp 2122260223 192.168.1.20 54321 typ host generation 0";
const sdp = (...c) => ["v=0", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", ...c, ""].join("\r\n");

async function newPeer(env, keys, deps) {
  const { client, suite } = clientFor(env, keys, deps);
  const identity = await suite.generateIdentity();
  const session = await client.session({ sp: identity.sp, ap: identity.ap });
  return { client, suite, identity, session };
}

test("session issues a verifiable certificate bound to the submitted keys", async () => {
  const { env, keys } = await makeEnv();
  const peer = await newPeer(env, keys);
  const payload = await peer.suite.verifyCert(peer.session.cert);
  assert.equal(payload.id, await peer.suite.peerIdOf(peer.identity.sp, peer.identity.ap));
  assert.equal(payload.sp, peer.identity.sp);
  assert.equal(payload.shard, "main-0");
  assert.ok(payload.exp - payload.iat <= 24 * 3600 * 1000);
  const published = await peer.client.keys();
  assert.deepEqual(published.pub, keys.publicJwk);
});

test("everything except session and keys needs a valid token", async () => {
  const { env, keys } = await makeEnv();
  const call = workerFetch(env);
  for (const path of ["/api/turn", "/api/bootstrap/join", "/api/bootstrap/greet", "/api/bootstrap/answer"]) {
    assert.equal((await call(path, { method: "POST", body: "{}" })).status, 401, path);
    assert.equal((await call(path, { method: "POST", body: "{}", headers: { Authorization: "Bearer a.b.9999999999999.c" } })).status, 401);
  }
  const peer = await newPeer(env, keys);
  // Change a signature character that carries all 6 bits; the last one has 2 padding bits and may not change the signature.
  const at = peer.client.token.length - 2;
  const tampered = peer.client.token.slice(0, at) + (peer.client.token[at] === "A" ? "B" : "A") + peer.client.token.slice(at + 1);
  assert.equal((await call("/api/bootstrap/join", { method: "POST", body: "{}", headers: { Authorization: `Bearer ${tampered}` } })).status, 401);
  assert.equal((await call("/api/bootstrap/join", { method: "POST", body: "{}", headers: { Authorization: `Bearer ${peer.client.token}` } })).status, 200);
  // expired
  const late = workerFetch(env, { now: () => Date.now() + 2 * 3600 * 1000 });
  assert.equal((await late("/api/bootstrap/join", { method: "POST", body: "{}", headers: { Authorization: `Bearer ${peer.client.token}` } })).status, 401);
});

test("bad public keys and missing Turnstile are refused", async () => {
  const { env } = await makeEnv({ TURNSTILE_SECRET: "ts" });
  const call = workerFetch(env, { fetch: async (url, init) => ({ json: async () => ({ success: init.body.get("response") === "good" }) }) });
  const post = (body) => call("/api/session", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post({ sp: "x", ap: "y" })).status, 403, "no turnstile token");
  assert.equal((await post({ sp: "x", ap: "y", turnstileToken: "bad" })).status, 403);
  assert.equal((await post({ sp: "x", ap: "y", turnstileToken: "good" })).status, 400, "turnstile ok, keys invalid");
  assert.equal((await post({ sp: "A".repeat(87), ap: "A".repeat(87), turnstileToken: "good" })).status, 400, "not curve points");
});

test("ICE API falls back to STUN by default and client has no unauthenticated fetch", async () => {
  const requests = [];
  const client = new BootstrapClient({
    fetchImpl: async (url) => {
      requests.push(url);
      throw new Error("unexpected request");
    }
  });
  assert.deepEqual(await client.iceServers(), [{ urls: "stun:stun.cloudflare.com:3478" }]);
  assert.deepEqual(requests, []);
});

test("authenticated ICE API returns STUN and Metered ICE with bounded request reuse", async () => {
  const { env, keys } = await makeEnv({ ICE_PROVIDER: "stun" });
  const peer = await newPeer(env, keys);
  const plain = await peer.client.iceServers();
  assert.deepEqual(plain, [{ urls: "stun:stun.cloudflare.com:3478" }]);

  let turnCalls = 0;
  const meteredEnv = { ...env, ICE_PROVIDER: "metered", METERED_APP: "game", METERED_API_KEY: "private" };
  const client = new BootstrapClient({
    fetchImpl: async (url, init) => {
      if (url === "/api/turn") {
        turnCalls++;
        assert.match(init.headers.Authorization, /^Bearer /);
        return new Response(JSON.stringify({ iceServers: [{ urls: "stun:stun.metered.ca" }, { urls: "turn:relay.metered.ca", username: "u", credential: "p" }], ttl: 3600 }));
      }
      return workerFetch(meteredEnv)(url, init);
    }
  });
  await client.session({ sp: peer.identity.sp, ap: peer.identity.ap });
  const [a, b] = await Promise.all([client.iceServers(), client.iceServers()]);
  assert.deepEqual(a, b);
  assert.equal(a.length, 2);
  assert.equal(turnCalls, 1, "concurrent calls share one API request");
  await client.iceServers();
  assert.equal(turnCalls, 1, "successful credentials are cached");
});

test("client falls back to STUN and caches failure briefly", async () => {
  let calls = 0;
  const client = new BootstrapClient({ fetchImpl: async () => { calls++; throw new Error("offline"); } });
  client.token = "session-token";
  const [a, b] = await Promise.all([client.iceServers(), client.iceServers()]);
  assert.deepEqual(a, [{ urls: "stun:stun.cloudflare.com:3478" }]);
  assert.deepEqual(b, a);
  assert.equal(calls, 1);
});

test("mesh stays on STUN unless explicitly enabled while games request TURN", async () => {
  const requested = [];
  const client = new BootstrapClient({ fetchImpl: async (url) => {
    requested.push(url);
    return new Response(JSON.stringify({ iceServers: [{ urls: "stun:stun.example" }, { urls: "turn:relay.example", username: "u", credential: "p" }], ttl: 3600 }));
  } });
  client.token = "token";
  assert.equal((await client.iceServers("mesh")).length, 1);
  assert.equal(requested.length, 0);
  assert.equal((await client.iceServers("game")).length, 2);
  assert.equal(requested.length, 1);
  const meshTurn = new BootstrapClient({ fetchImpl: client.fetchImpl, turnForMesh: true });
  meshTurn.token = "token";
  assert.equal((await meshTurn.iceServers("mesh")).length, 2);
});

test("/api/turn returns provider servers, uses STUN on failure, and has its own limit", async () => {
  const counts = new Map();
  const { env, keys } = await makeEnv({
    ICE_PROVIDER: "metered",
    METERED_APP: "game",
    METERED_API_KEY: "server-only",
    RATE_LIMITER: { limit: async ({ key }) => {
      const count = (counts.get(key) || 0) + 1;
      counts.set(key, count);
      return { success: !key.startsWith("turn:") || count <= 10 };
    } }
  });
  const peer = await newPeer(env, keys);
  const request = () => handleOnline(new Request("https://game.test/api/turn", {
    method: "POST",
    headers: { Authorization: `Bearer ${peer.client.token}`, "CF-Connecting-IP": "198.51.100.55" }
  }), env, { fetch: async (url) => {
    assert.match(url, /game\.metered\.live/);
    return { ok: true, json: async () => [{ urls: "turn:relay.metered.ca", username: "u", credential: "p" }] };
  } });
  const first = await request();
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).iceServers.map((server) => server.urls), ["stun:stun.cloudflare.com:3478", "turn:relay.metered.ca"]);
  const statuses = [];
  for (let i = 0; i < 10; i++) statuses.push((await request()).status);
  assert.ok(statuses.includes(429), "TURN has a 10 request per minute bucket");

  const { env: downEnv } = await makeEnv({ ICE_PROVIDER: "metered", METERED_APP: "game", METERED_API_KEY: "bad" });
  const downPeer = await newPeer(downEnv, keys);
  const fallback = await handleOnline(new Request("https://game.test/api/turn", {
    method: "POST", headers: { Authorization: `Bearer ${downPeer.client.token}` }
  }), downEnv, { fetch: async () => { throw new Error("provider error with secret"); } });
  assert.equal(fallback.status, 200);
  assert.deepEqual((await fallback.json()).iceServers, [{ urls: "stun:stun.cloudflare.com:3478" }]);
});

test("greeters, joiners and the answer round trip through the Worker", async () => {
  const { env, keys } = await makeEnv();
  const [g1, g2, g3, g4, joiner] = await Promise.all([1, 2, 3, 4, 5].map(() => newPeer(env, keys)));
  for (const g of [g1, g2, g3]) {
    const res = await g.client.greet({ epoch: 1, add: [{ id: "o1", sdp: sdp(RELAY) }, { id: "o2", sdp: sdp(RELAY) }], keep: [] });
    assert.equal(res.standDown, false);
    assert.deepEqual(res.ids.sort(), ["o1", "o2"]);
  }
  assert.equal((await g4.client.greet({ epoch: 1, add: [{ id: "x", sdp: sdp(RELAY) }] })).standDown, true, "only three greeters at a time");

  const joined = await joiner.client.join();
  assert.equal(joined.offers.length, 2);
  assert.notEqual(joined.offers[0].greeterId, joined.offers[1].greeterId, "offers come from different greeters");
  const first = joined.offers[0];
  assert.ok((await joiner.client.answer({ id: first.id, claimToken: first.claimToken, answer: sdp(RELAY) })).ok);
  const owner = [g1, g2, g3].find(async (g) => (await g.suite.peerIdOf(g.identity.sp, g.identity.ap)) === first.greeterId);
  const ids = await Promise.all([g1, g2, g3].map(async (g) => ({ g, id: await g.suite.peerIdOf(g.identity.sp, g.identity.ap) })));
  const greeter = ids.find((x) => x.id === first.greeterId).g;
  const delivered = await greeter.client.greet({ epoch: 1, keep: ["o1", "o2"] });
  assert.equal(delivered.answers.length, 1);
  assert.equal(delivered.hot, true);
  assert.equal(owner !== undefined, true);
  // someone else cannot answer with a stolen claim token
  const second = joined.offers[1];
  await assert.rejects(g4.client.answer({ id: second.id, claimToken: second.claimToken, answer: sdp(RELAY) }), /not-claimed/);
});

test("Worker forwards valid direct ICE candidates and rejects malformed SDP", async () => {
  const { env, keys, objects } = await makeEnv();
  const g = await newPeer(env, keys);
  const accepted = await g.client.greet({ epoch: 1, add: [{ id: "o", sdp: sdp(HOST) }] });
  assert.deepEqual(accepted.ids, ["o"]);
  await assert.rejects(g.client.greet({ epoch: 2, add: [{ id: "bad", sdp: sdp("a=candidate:junk") }] }), /bad-request/);
  await assert.rejects(g.client.greet({ epoch: 1, add: [{ id: "o", sdp: "x".repeat(20000) }] }), /bad-request/);
  await assert.rejects(g.client.answer({ id: "o", claimToken: "t", answer: sdp("a=candidate:junk") }), /bad-request/);
  assert.equal(objects.size, 1, "malformed SDP is rejected before addressing another shard object");
});

test("origins are enforced and requests are rate limited", async () => {
  const { env } = await makeEnv({ ALLOWED_ORIGINS: "https://game.example" });
  const call = workerFetch(env);
  assert.equal((await call("/api/keys")).status, 200, "same-origin GET may omit Origin");
  const denied = await call("/api/keys", { headers: { Origin: "https://evil.example" } });
  assert.equal(denied.status, 403);
  const ok = await call("/api/keys", { headers: { Origin: "https://game.example" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), "https://game.example");
  const flood = [];
  for (let i = 0; i < 12; i++) {
    flood.push((await handleFromSameIp(env)).status);
  }
  assert.ok(flood.includes(429), "session creation is limited per IP");
});

import { handleOnline } from "../src/online.js";
function handleFromSameIp(env) {
  return handleOnline(new Request("https://game.test/api/session", { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.77", Origin: "https://game.example" }, body: "{}" }), env);
}
