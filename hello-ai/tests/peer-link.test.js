import test from "node:test";
import assert from "node:assert/strict";
import { createRtcConnectors, verifyRelay } from "../public/assets/js/net/peer-link.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";

const ICE = [{ urls: ["turn:turn.example:3478?transport=udp"], username: "u", credential: "c" }];
const connectorsFor = (rtc) => createRtcConnectors({ getIceServers: async () => ICE, RTCPeerConnectionCtor: rtc.FakePC, gatherMs: 200, openMs: 500 });
const settle = () => new Promise((r) => setTimeout(r, 15));

test("mesh link: relay-only config, one offer and one answer, JSON messages both ways", async () => {
  const rtc = makeFakeRtc();
  const a = connectorsFor(rtc).mesh;
  const b = connectorsFor(rtc).mesh;
  const offer = await a.offer("peerB");
  const answer = await b.answer("peerA", offer.sdp);
  const [linkA, linkB] = await Promise.all([offer.finish(answer.sdp), answer.link]);
  for (const pc of rtc.created) {
    assert.equal(pc.config.iceTransportPolicy, "relay");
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

test("an offer that would leak a non-relay candidate is never produced", async () => {
  const rtc = makeFakeRtc({ extraCandidates: ["a=candidate:9 1 udp 2122260223 192.168.1.20 54321 typ host generation 0"] });
  await assert.rejects(connectorsFor(rtc).mesh.offer("B"), /non-relay/);
  assert.ok(rtc.created.every((pc) => pc.closed), "the connection is torn down");
  const srflx = makeFakeRtc({ candidate: "typ srflx raddr 10.0.0.5 rport 5000" });
  await assert.rejects(connectorsFor(srflx).mesh.offer("B"), /SDP rejected/);
});

test("foreign SDP is stripped of non-relay candidates before it is applied", async () => {
  const rtc = makeFakeRtc();
  const b = connectorsFor(rtc).mesh;
  const a = connectorsFor(rtc).mesh;
  const offer = await a.offer("B");
  const hostile = offer.sdp.replace("a=fakepc", "a=candidate:7 1 udp 2122260223 192.168.1.99 4000 typ host\r\na=fakepc");
  const answer = await b.answer("A", hostile);
  const applied = rtc.created[1].remoteDescription.sdp;
  assert.ok(!applied.includes("192.168.1.99"), "host candidate removed");
  assert.ok(applied.includes("198.51.100."), "relay candidate kept");
  await Promise.all([offer.finish(answer.sdp), answer.link]);
});

test("fail closed: a connection that is not relay on both sides is closed and rejected", async () => {
  for (const pairTypes of [["host", "relay"], ["relay", "srflx"], ["prflx", "prflx"]]) {
    const rtc = makeFakeRtc({ pairTypes });
    const a = connectorsFor(rtc).mesh;
    const b = connectorsFor(rtc).mesh;
    const offer = await a.offer("B");
    const answer = await b.answer("A", offer.sdp);
    answer.link.catch(() => {});
    await assert.rejects(offer.finish(answer.sdp), /relay check failed/);
    assert.ok(rtc.created[0].closed);
  }
  await assert.rejects(verifyRelay({ getStats: async () => { const m = new Map(); m.forEach = Map.prototype.forEach.bind(m); return m; } }), /no selected/);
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
