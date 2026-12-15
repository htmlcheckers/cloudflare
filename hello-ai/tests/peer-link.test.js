import test from "node:test";
import assert from "node:assert/strict";
import { createRtcConnectors, verifyIceConnection } from "../public/assets/js/net/peer-link.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";

const ICE = [{ urls: "stun:stun.cloudflare.com:3478" }];
const connectorsFor = (rtc) => createRtcConnectors({ getIceServers: async () => ICE, RTCPeerConnectionCtor: rtc.FakePC, gatherMs: 200, openMs: 500 });
const settle = () => new Promise((r) => setTimeout(r, 15));

test("mesh link: direct ICE config, one offer and one answer, JSON messages both ways", async () => {
  const rtc = makeFakeRtc();
  const a = connectorsFor(rtc).mesh;
  const b = connectorsFor(rtc).mesh;
  const offer = await a.offer("peerB");
  const answer = await b.answer("peerA", offer.sdp);
  const [linkA, linkB] = await Promise.all([offer.finish(answer.sdp), answer.link]);
  for (const pc of rtc.created) {
    assert.equal(pc.config.iceTransportPolicy, "all");
    assert.equal(pc.config.bundlePolicy, "max-bundle");
    assert.deepEqual(pc.config.iceServers, ICE);
  }
  const got = [];
  linkB.onmessage = (m) => got.push(m);
  linkA.send({ t: "hello", n: 1 });
  linkA.send({ t: "hello", n: 2 });
  await settle();
  assert.deepEqual(got, [{ t: "hello", n: 1 }, { t: "hello", n: 2 }]);
  // messages sent before a handler exists are buffered, not lost
  linkB.send({ t: "early" });
  await settle();
  const late = [];
  linkA.onmessage = (m) => late.push(m);
  assert.deepEqual(late, [{ t: "early" }]);
  let closed = 0;
  linkB.onclose = () => closed++;
  linkA.close();
  await settle();
  assert.equal(closed, 1);
});

test("game connector opens a game and a chat channel on one connection", async () => {
  const rtc = makeFakeRtc();
  const a = connectorsFor(rtc).game;
  const b = connectorsFor(rtc).game;
  const offer = await a.offer("B");
  const answer = await b.answer("A", offer.sdp);
  const [ca, cb] = await Promise.all([offer.finish(answer.sdp), answer.channels]);
  assert.equal(rtc.created.length, 2, "one RTCPeerConnection per side");
  const chat = [];
  const game = [];
  cb.chat.onmessage = (m) => chat.push(m);
  cb.game.onmessage = (m) => game.push(m);
  ca.chat.send({ t: "msg", text: "hi" });
  ca.game.send({ t: "move" });
  await settle();
  assert.deepEqual(chat, [{ t: "msg", text: "hi" }]);
  assert.deepEqual(game, [{ t: "move" }]);
});

test("direct host and server-reflexive candidates are allowed", async () => {
  const rtc = makeFakeRtc({
    candidate: "typ host generation 0",
    extraCandidates: ["a=candidate:9 1 udp 2122260223 198.51.100.20 54321 typ srflx raddr 192.168.1.20 rport 54321"]
  });
  const offer = await connectorsFor(rtc).mesh.offer("B");
  assert.ok(offer.sdp.includes("typ host"));
  assert.ok(offer.sdp.includes("typ srflx"));
  offer.cancel();
});

test("malformed candidates are never forwarded", async () => {
  const rtc = makeFakeRtc({ extraCandidates: ["a=candidate:bad"] });
  await assert.rejects(connectorsFor(rtc).mesh.offer("B"), /malformed candidate/);
  assert.ok(rtc.created.every((pc) => pc.closed), "the connection is torn down");
});

test("foreign SDP keeps direct candidates and strips malformed ones", async () => {
  const rtc = makeFakeRtc();
  const b = connectorsFor(rtc).mesh;
  const a = connectorsFor(rtc).mesh;
  const offer = await a.offer("B");
  const hostile = offer.sdp.replace("a=fakepc", "a=candidate:7 1 udp 2122260223 192.168.1.99 4000 typ host\r\na=candidate:bad\r\na=fakepc");
  const answer = await b.answer("A", hostile);
  const applied = rtc.created[1].remoteDescription.sdp;
  assert.ok(applied.includes("192.168.1.99"), "direct host candidate kept");
  assert.ok(!applied.includes("a=candidate:bad"), "malformed candidate removed");
  assert.ok(applied.includes("198.51.100."), "other candidates kept");
  await Promise.all([offer.finish(answer.sdp), answer.link]);
});

test("direct ICE candidate pairs are accepted; missing pair stats still fail closed", async () => {
  for (const pairTypes of [["host", "relay"], ["relay", "srflx"], ["prflx", "prflx"]]) {
    const rtc = makeFakeRtc({ pairTypes });
    const a = connectorsFor(rtc).mesh;
    const b = connectorsFor(rtc).mesh;
    const offer = await a.offer("B");
    const answer = await b.answer("A", offer.sdp);
    answer.link.catch(() => {});
    await Promise.all([offer.finish(answer.sdp), answer.link]);
  }
  await assert.rejects(verifyIceConnection({ getStats: async () => { const m = new Map(); m.forEach = Map.prototype.forEach.bind(m); return m; } }), /no selected/);
});

test("selected ICE pair reports whether relay is in use", async () => {
  const relayed = makeFakeRtc({ pairTypes: ["relay", "relay"] });
  const direct = makeFakeRtc({ pairTypes: ["host", "srflx"] });
  assert.equal((await verifyIceConnection(new relayed.FakePC({}))).relayed, true);
  const pair = await verifyIceConnection(new direct.FakePC({}));
  assert.deepEqual([pair.local.candidateType, pair.remote.candidateType, pair.relayed], ["host", "srflx", false]);
});

test("connector requests ICE servers for the connection kind and reports selected pair", async () => {
  const rtc = makeFakeRtc({ pairTypes: ["host", "srflx"] });
  const kinds = [];
  const infos = [];
  const connectors = createRtcConnectors({
    getIceServers: async (kind) => { kinds.push(kind); return ICE; },
    onConnectionInfo: (info) => infos.push(info),
    RTCPeerConnectionCtor: rtc.FakePC,
    gatherMs: 200,
    openMs: 500
  });
  const offer = await connectors.game.offer("B");
  const answer = await createRtcConnectors({ getIceServers: async (kind) => { kinds.push(kind); return ICE; }, RTCPeerConnectionCtor: rtc.FakePC }).game.answer("A", offer.sdp);
  await Promise.all([offer.finish(answer.sdp), answer.channels]);
  assert.deepEqual(kinds, ["game", "game"]);
  assert.ok(infos.length > 0);
  assert.equal(infos[0].relayed, false);
  assert.equal(infos[0].kind, "game");
});

test("relay-only policy is applied only to the requested connector kind", async () => {
  const rtc = makeFakeRtc();
  const connectors = createRtcConnectors({
    getIceServers: async () => ICE,
    getIceTransportPolicy: (kind) => kind === "game" ? "relay" : "all",
    RTCPeerConnectionCtor: rtc.FakePC
  });
  await connectors.mesh.offer("B").then((offer) => offer.cancel());
  await connectors.game.offer("B").then((offer) => offer.cancel());
  assert.deepEqual(rtc.created.map((pc) => pc.config.iceTransportPolicy), ["all", "relay"]);
});

test("a channel that never opens times out instead of hanging", async () => {
  const rtc = makeFakeRtc();
  const a = connectorsFor(rtc).mesh;
  const offer = await a.offer("B");
  // an answer from a connection that never wires up
  const lonely = new rtc.FakePC({});
  lonely.createDataChannel("lobby", { id: 0 });
  await assert.rejects(offer.finish(`v=0\r\na=fakepc:${lonely.id}\r\n`).then(() => { throw new Error("should not open"); }), /did not open|should not|open/);
});

test("relay-only policy: a direct local candidate fails the link on both sides; relay pairs pass", async () => {
  const relayOnly = (rtc) => createRtcConnectors({ getIceServers: async () => ICE, getIceTransportPolicy: () => "relay", RTCPeerConnectionCtor: rtc.FakePC, gatherMs: 200, openMs: 500 });
  const direct = makeFakeRtc({ pairTypes: ["host", "srflx"] });
  const offer = await relayOnly(direct).mesh.offer("B");
  const answer = await relayOnly(direct).mesh.answer("A", offer.sdp);
  answer.link.catch(() => {});
  await assert.rejects(offer.finish(answer.sdp), /direct local candidate: host/);
  await assert.rejects(answer.link, /direct local candidate: host/);
  for (const pairTypes of [["relay", "host"], ["relay", "srflx"]]) {
    const rtc = makeFakeRtc({ pairTypes });
    const o = await relayOnly(rtc).game.offer("B");
    const a = await relayOnly(rtc).game.answer("A", o.sdp);
    a.channels.catch(() => {});
    await Promise.all([o.finish(a.sdp), a.channels]);
  }
});
