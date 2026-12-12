import test from "node:test";
import assert from "node:assert/strict";
import { canon } from "../public/assets/js/net/canon.js";
import { TokenBucket, SeenCache } from "../public/assets/js/net/limits.js";
import { assertIceCandidates, inspectSdp, stripInvalidCandidates } from "../public/assets/js/net/sdp.js";
import {
  isSuspiciousText, parseChatMessage, parseGameMessage, sanitizeChat, sanitizeName
} from "../public/assets/js/net/protocol.js";
import { makeAuthority } from "./helpers/certs.js";
import { PresenceTable } from "../public/assets/js/net/gossip.js";
import { OnlineNode } from "../public/assets/js/net/node.js";

const RELAY = "a=candidate:1 1 udp 41885439 198.51.100.7 50000 typ relay raddr 0.0.0.0 rport 0 generation 0";
const HOST = "a=candidate:2 1 udp 2122260223 192.168.1.20 54321 typ host generation 0";
const SRFLX = "a=candidate:3 1 udp 1686052607 203.0.113.9 54321 typ srflx raddr 192.168.1.20 rport 54321";
const LEAKY_RELAY = "a=candidate:4 1 udp 41885439 198.51.100.7 50000 typ relay raddr 192.168.1.20 rport 54321";
const sdp = (...cands) => ["v=0", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", ...cands, "a=end-of-candidates", ""].join("\r\n");

test("canon is order independent and ignores sig", () => {
  assert.equal(canon({ b: 1, a: [2, { d: 1, c: 2 }], sig: "x" }), canon({ a: [2, { c: 2, d: 1 }], b: 1 }));
});

test("token bucket and seen cache", () => {
  let t = 0;
  const bucket = new TokenBucket({ rate: 10, burst: 20, now: () => t });
  assert.equal(bucket.take(20), true);
  assert.equal(bucket.take(1), false);
  assert.equal(bucket.waitMs(5), 500);
  t += 500;
  assert.equal(bucket.take(5), true);
  const seen = new SeenCache({ ttlMs: 1000, max: 2, now: () => t });
  assert.equal(seen.seen("a"), false);
  assert.equal(seen.seen("a"), true);
  seen.seen("b"); seen.seen("c");
  assert.equal(seen.seen("a"), false, "evicted by max size");
  t += 2000;
  assert.equal(seen.seen("c"), false, "expired");
});

test("SDP guard accepts direct ICE candidates and strips malformed candidates", () => {
  assert.equal(inspectSdp(sdp(RELAY)).ok, true);
  assert.equal(inspectSdp(sdp(HOST)).ok, true);
  assert.equal(inspectSdp(sdp(SRFLX)).ok, true);
  assert.equal(inspectSdp(sdp(LEAKY_RELAY)).ok, true, "direct ICE may include related addresses");
  assert.equal(inspectSdp(sdp("a=candidate:junk")).ok, false);
  assert.throws(() => assertIceCandidates(sdp("a=candidate:junk")), /malformed candidate/);
  const stripped = stripInvalidCandidates(sdp(HOST, RELAY, SRFLX, LEAKY_RELAY, "a=candidate:junk"));
  assert.ok(stripped.includes("192.168.1.20") && stripped.includes("198.51.100.7") && stripped.includes("203.0.113.9"));
  assert.ok(!stripped.includes("a=candidate:junk"));
  assert.equal(inspectSdp(stripped).ok, true);
  assert.equal(inspectSdp("x".repeat(20000)).ok, false);
});

test("game messages are validated", () => {
  assert.deepEqual(parseGameMessage({ t: "move", from: 4, to: 9, rev: 0 }), { t: "move", from: 4, to: 9, rev: 0, n: undefined, m: undefined });
  for (const bad of [
    null, {}, { t: "move", from: -1, to: 2, rev: 0 }, { t: "move", from: 1.5, to: 2, rev: 0 },
    { t: "move", from: 1, to: 2, rev: 0, n: 5 }, { t: "draw", action: "nope" }, { t: "hello", v: 2 },
    { t: "hello", v: 1, ruleset: "chess", color: "white" }, { t: "ping", n: "x" }
  ]) assert.equal(parseGameMessage(bad), null, JSON.stringify(bad));
  assert.equal(parseGameMessage({ t: "hello", v: 1, name: "<b>x", ruleset: "british", color: "white" }).name, "Player");
  assert.equal(parseGameMessage({ t: "future-message" }).t, "unknown");
  assert.equal(parseGameMessage({ t: "ack", rev: 2 }).rev, 2);
  assert.equal(parseGameMessage({ t: "move", from: 4, to: 9, rev: 0, m: "signed" }).m, "signed");
  assert.deepEqual(parseGameMessage({ t: "rematch", action: "ready", seatHash: "s".repeat(43), gameId: "g".repeat(16) }), {
    t: "rematch", action: "ready", seatHash: "s".repeat(43), gameId: "g".repeat(16)
  });
  assert.deepEqual(parseGameMessage({ t: "rematch", action: "start", gameId: "g".repeat(16) }), {
    t: "rematch", action: "start", gameId: "g".repeat(16)
  });
  assert.equal(parseGameMessage({ t: "rematch", action: "ready", seatHash: "short" }), null);
});

test("chat and names are sanitised", () => {
  assert.equal(sanitizeName("  Marie\u0000  "), "Marie");
  assert.equal(sanitizeName("<script>"), "Player");
  assert.equal(sanitizeChat("  hi\u202e   there \u0007"), "hi there");
  assert.equal(sanitizeChat("x".repeat(500)).length, 280);
  assert.equal(parseChatMessage({ t: "msg", text: "   " }), null);
  assert.equal(parseChatMessage({ t: "msg", text: "ok", id: "z".repeat(50) }).id.length, 16);
  assert.equal(isSuspiciousText("visit https://evil.example"), true);
  assert.equal(isSuspiciousText("call 06 12 34 56 78 now"), true);
  assert.equal(isSuspiciousText("nice move, see you at 8"), false);
});

test("crypto suite: certificates, signatures, end-to-end encryption", async () => {
  const { suite, issue } = await makeAuthority();
  const a = await issue(await suite.generateIdentity());
  const b = await issue(await suite.generateIdentity());
  const payload = await suite.verifyCert(a.cert);
  assert.equal(payload.id, a.id);
  assert.equal(payload.shard, "eu-0");
  assert.equal(await suite.verifyCert(a.cert.slice(0, -2) + "AA"), null, "tampered cert");

  const sig = await suite.sign(a, "hello");
  assert.equal(await suite.verify(a.sp, "hello", sig), true);
  assert.equal(await suite.verify(a.sp, "hellO", sig), false);
  assert.equal(await suite.verify(b.sp, "hello", sig), false);

  const k1 = await suite.sharedKey(a, b.ap);
  const k2 = await suite.sharedKey(b, a.ap);
  const box = await suite.encrypt(k1, "secret sdp", "a>b");
  assert.equal(await suite.decrypt(k2, box, "a>b"), "secret sdp");
  await assert.rejects(suite.decrypt(k2, box, "a>c"), "aad mismatch");
});

test("expired certificates are rejected", async () => {
  let t = 1_000_000;
  const { suite, issue } = await makeAuthority({ now: () => t });
  const a = await issue(await suite.generateIdentity(), 1000);
  assert.ok(await suite.verifyCert(a.cert));
  t += 2000;
  assert.equal(await suite.verifyCert(a.cert), null);
});

test("a listing names its room and claim together, or neither", async () => {
  const now = Date.now();
  const listing = { id: "abc12345", name: "Ann", ruleset: "british", color: "white" };
  const presence = (l) => ({ t: "pres", owner: "owner1", seq: 1, exp: now + 60000, listings: [l], sig: "x" });
  const accepts = async (l) => (await new PresenceTable({ suite: null, directory: null, now: () => now }).accept(presence(l), { trusted: true }));
  const claim = "c".repeat(16);
  assert.equal(await accepts({ ...listing, room: "room1234", claim }), "new");
  assert.equal(await accepts({ ...listing, room: "room1234" }), "invalid", "room without claim");
  assert.equal(await accepts({ ...listing, claim }), "invalid", "claim without room");
  assert.equal(await accepts({ ...listing, room: "short", claim }), "invalid", "room id too short");
  assert.equal(await accepts({ ...listing, room: "room1234", claim: "c".repeat(8) }), "invalid", "claim too short");

  const table = new PresenceTable({ suite: null, directory: null, now: () => now });
  await table.accept(presence({ ...listing, room: "room1234", claim }), { trusted: true });
  assert.deepEqual(table.listings()[0], { key: "owner1:abc12345", owner: "owner1", id: "abc12345", name: "Ann", ruleset: "british", color: "white", exp: now + 60000, room: "room1234", claim });
});

test("quick match takes room listings only through the room join", async () => {
  const roomListing = { owner: "owner1", id: "abc12345", room: "room1234", claim: "c".repeat(16), ruleset: "british", exp: 2 };
  const node = new OnlineNode({ suite: {}, api: {}, connectors: {}, clock: { now: () => 0, after: () => () => {} } });
  node.identity = { id: "me" };
  node.mesh = { listings: () => [roomListing] };
  await assert.rejects(node.quickMatch({ ruleset: "british" }), /none-available/, "no room join supplied: skipped");
  const joined = [];
  const game = await node.quickMatch({ ruleset: "british", joinRoom: async (l) => (joined.push(l), { color: "black" }) });
  assert.deepEqual(game, { color: "black" });
  assert.equal(joined[0], roomListing);
});

test("a hidden tab keeps the node up while it hosts a game (REVIEW §3.4)", () => {
  const timers = [];
  const clock = { now: () => 0, after: (ms, fn) => { const t = { fn, live: true }; timers.push(t); return () => { t.live = false; }; } };
  const runDue = () => timers.splice(0).filter((t) => t.live).forEach((t) => t.fn());
  const node = new OnlineNode({ suite: {}, api: {}, connectors: {}, clock });
  let stopped = 0;
  Object.assign(node, { state: "online", games: new Map([["g1", {}]]), stop() { stopped += 1; } });
  node.cfg.hiddenLeaveMs = 120000;
  node.setVisible(false);
  runDue();
  assert.equal(stopped, 0, "a hosted game keeps the node running");
  assert.ok(node.hiddenTimer, "the check re-arms while the game is hosted");
  node.games.clear();
  runDue();
  assert.equal(stopped, 1, "without a hosted game the hidden node pauses as before");
  assert.equal(node.pausedByHidden, true);
});
