import { assertRelayOnly, stripNonRelay } from "./sdp.js";

const MAX_MESSAGE = 16384;

/** Resolves once ICE gathering has finished (or the timeout passes: relay gathering is fast). */
export function gatherComplete(pc, timeoutMs = 3000) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => pc.iceGatheringState === "complete" && done();
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

/**
 * Fail closed: the selected candidate pair must be relay on both sides.
 * Anything else (or no answer from getStats) means the connection is not used.
 */
export async function verifyRelay(pc) {
  const stats = await pc.getStats();
  const byId = new Map();
  stats.forEach((report) => byId.set(report.id, report));
  let pair = null;
  stats.forEach((report) => {
    if (report.type === "transport" && report.selectedCandidatePairId) pair = byId.get(report.selectedCandidatePairId);
  });
  if (!pair) {
    stats.forEach((report) => {
      if (report.type === "candidate-pair" && report.state === "succeeded" && (report.nominated || report.selected)) pair = report;
    });
  }
  if (!pair) throw new Error("relay check failed: no selected candidate pair");
  const local = byId.get(pair.localCandidateId);
  const remote = byId.get(pair.remoteCandidateId);
  if (!local || !remote || local.candidateType !== "relay" || remote.candidateType !== "relay") {
    throw new Error(`relay check failed: ${local && local.candidateType}/${remote && remote.candidateType}`);
  }
}

function waitOpen(channel, ms) {
  if (channel.readyState === "open") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("data channel did not open")), ms);
    channel.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    channel.addEventListener("close", () => {
      clearTimeout(timer);
      reject(new Error("data channel closed"));
    });
  });
}

/** JSON link over a data channel: { send, close, onmessage, onclose }; buffers until onmessage is set. */
export function wrapChannel(channel, closeAll) {
  const buffer = [];
  let handler = null;
  const link = {
    send(message) {
      channel.send(JSON.stringify(message));
    },
    close() {
      closeAll();
    },
    set onmessage(fn) {
      handler = fn;
      if (fn) buffer.splice(0).forEach((m) => fn(m));
    },
    get onmessage() {
      return handler;
    },
    onclose: null
  };
  channel.onmessage = (event) => {
    if (typeof event.data !== "string" || event.data.length > MAX_MESSAGE) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (handler) handler(message);
    else if (buffer.length < 200) buffer.push(message);
  };
  channel.onclose = () => {
    if (link.onclose) link.onclose();
  };
  return link;
}

/**
 * WebRTC connectors for the mesh and for games. Every connection is relay-only,
 * uses one full (non-trickle) offer and answer, filters foreign SDP, and is
 * verified through getStats() before it is used.
 */
export function createRtcConnectors({ getIceServers, RTCPeerConnectionCtor = globalThis.RTCPeerConnection, gatherMs = 3000, openMs = 15000 }) {
  async function newPc() {
    const pc = new RTCPeerConnectionCtor({
      iceServers: await getIceServers(),
      iceTransportPolicy: "relay",
      bundlePolicy: "max-bundle"
    });
    return pc;
  }

  const channelSpecs = {
    mesh: [{ label: "lobby", id: 0 }],
    game: [{ label: "game", id: 0 }, { label: "chat", id: 1 }]
  };

  function openChannels(pc, kind) {
    return channelSpecs[kind].map(({ label, id }) => pc.createDataChannel(label, { negotiated: true, id, ordered: true }));
  }

  /** Wait for the channels, verify the relay, and shape the result for the mesh or the game. */
  async function finishLink(pc, channels, kind) {
    await Promise.all(channels.map((c) => waitOpen(c, openMs)));
    await verifyRelay(pc);
    const close = () => pc.close();
    return kind === "mesh"
      ? wrapChannel(channels[0], close)
      : { game: wrapChannel(channels[0], close), chat: wrapChannel(channels[1], close), close };
  }

  const make = (kind) => ({
    async offer() {
      const pc = await newPc();
      try {
        const channels = openChannels(pc, kind);
        await pc.setLocalDescription(await pc.createOffer());
        await gatherComplete(pc, gatherMs);
        const sdp = assertRelayOnly(pc.localDescription.sdp);
        return {
          sdp,
          cancel: () => pc.close(),
          finish: async (answerSdp) => {
            try {
              await pc.setRemoteDescription({ type: "answer", sdp: stripNonRelay(answerSdp) });
              return await finishLink(pc, channels, kind);
            } catch (error) {
              pc.close();
              throw error;
            }
          }
        };
      } catch (error) {
        pc.close();
        throw error;
      }
    },

    async answer(peerId, offerSdp) {
      const pc = await newPc();
      try {
        const channels = openChannels(pc, kind);
        await pc.setRemoteDescription({ type: "offer", sdp: stripNonRelay(offerSdp) });
        await pc.setLocalDescription(await pc.createAnswer());
        await gatherComplete(pc, gatherMs);
        const sdp = assertRelayOnly(pc.localDescription.sdp);
        const done = finishLink(pc, channels, kind);
        done.catch(() => pc.close());
        return kind === "mesh" ? { sdp, link: done } : { sdp, channels: done };
      } catch (error) {
        pc.close();
        throw error;
      }
    }
  });

  return { mesh: make("mesh"), game: make("game") };
}
