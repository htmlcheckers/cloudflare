import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, workerFetch, clientFor } from "./helpers/worker-env.js";
import { createSuite } from "../public/assets/js/net/crypto-suite.js";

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
  const tampered = peer.client.token.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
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

test("TURN credentials come from Cloudflare, with the key kept server side", async () => {
  const { env, keys } = await makeEnv();
  let seen;
  const deps = { fetch: async (url, init) => { seen = { url, init }; return { ok: true, json: async () => ({ iceServers: [{ urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "u", credential: "c" }] }) }; } };
  const peer = await newPeer(env, keys, deps);
  const ice = await peer.client.iceServers();
  assert.equal(ice[0].username, "u");
  assert.match(seen.url, /rtc\.live\.cloudflare\.com\/v1\/turn\/keys\/key1\/credentials\/generate-ice-servers/);
  assert.equal(seen.init.headers.Authorization, "Bearer tok");
  assert.equal(JSON.parse(seen.init.body).ttl, 86400);
  await peer.client.iceServers(); // cached: no second upstream call
  const noTurn = await makeEnv({ TURN_KEY_ID: undefined });
  const p2 = await newPeer(noTurn.env, noTurn.keys);
  await assert.rejects(p2.client.iceServers(), /turn-unavailable/);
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

test("SDP that would leak an address never reaches the Durable Object", async () => {
  const { env, keys, objects } = await makeEnv();
  const g = await newPeer(env, keys);
  await assert.rejects(g.client.greet({ epoch: 1, add: [{ id: "o", sdp: sdp(RELAY, HOST) }] }), /bad-request/);
  await assert.rejects(g.client.greet({ epoch: 1, add: [{ id: "o", sdp: "x".repeat(20000) }] }), /bad-request/);
  await assert.rejects(g.client.answer({ id: "o", claimToken: "t", answer: sdp(HOST) }), /bad-request/);
  assert.equal(objects.size, 0, "rejected before any shard object was even addressed");
});

test("origins are enforced and requests are rate limited", async () => {
  const { env } = await makeEnv({ ALLOWED_ORIGINS: "https://game.example" });
  const call = workerFetch(env);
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
