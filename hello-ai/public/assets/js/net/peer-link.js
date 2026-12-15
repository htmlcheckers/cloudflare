import { assertIceCandidates, stripInvalidCandidates } from "./sdp.js";

const MAX_MESSAGE = 16384;

/** Resolves once ICE gathering has finished or the timeout passes. */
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
 * Fail closed unless stats confirm a selected pair with recognized ICE candidate types.
 */
export async function verifyIceConnection(pc) {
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
  if (!pair) throw new Error("ICE check failed: no selected candidate pair");
  const local = byId.get(pair.localCandidateId);
  const remote = byId.get(pair.remoteCandidateId);
  const allowedTypes = new Set(["host", "srflx", "prflx", "relay"]);
  if (!local || !remote || !allowedTypes.has(local.candidateType) || !allowedTypes.has(remote.candidateType)) {
    throw new Error(`ICE check failed: ${local && local.candidateType}/${remote && remote.candidateType}`);
  }
  return { local, remote, relayed: local.candidateType === "relay" || remote.candidateType === "relay" };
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
 * WebRTC connectors for the mesh and for games. Connections use direct ICE
 * candidates, one full (non-trickle) offer and answer, and validated SDP.
 */
export function createRtcConnectors({ getIceServers, getIceTransportPolicy = () => "all", onConnectionInfo = null, RTCPeerConnectionCtor = globalThis.RTCPeerConnection, gatherMs = 3000, openMs = 15000 }) {
  /** Builds the connection; returns it with whether the policy is relay-only (read after the ICE servers settle). */
  async function newPc(kind) {
    const iceServers = await getIceServers(kind);
    const iceTransportPolicy = getIceTransportPolicy(kind);
    const pc = new RTCPeerConnectionCtor({ iceServers, iceTransportPolicy, bundlePolicy: "max-bundle" });
    return { pc, relayOnly: iceTransportPolicy === "relay" };
  }

  const channelSpecs = {
    mesh: [{ label: "lobby", id: 0 }],
    game: [{ label: "game", id: 0 }, { label: "chat", id: 1 }]
  };

  function openChannels(pc, kind) {
    return channelSpecs[kind].map(({ label, id }) => pc.createDataChannel(label, { negotiated: true, id, ordered: true }));
  }

  /** Wait for the channels, verify the selected ICE pair, and shape the link result. */
  async function finishLink(pc, channels, kind, relayOnly) {
    await Promise.all(channels.map((c) => waitOpen(c, openMs)));
    const pair = await verifyIceConnection(pc);
    // Relay-only (Hide my IP): our side must send from a relay candidate, never host or srflx.
    if (relayOnly && pair.local.candidateType !== "relay") throw new Error(`Relay-only ICE used a direct local candidate: ${pair.local.candidateType}`);
    if (onConnectionInfo) onConnectionInfo({ kind, relayed: pair.relayed, localType: pair.local.candidateType, remoteType: pair.remote.candidateType });
    const close = () => pc.close();
    return kind === "mesh"
      ? wrapChannel(channels[0], close)
      : { game: wrapChannel(channels[0], close), chat: wrapChannel(channels[1], close), close };
  }

  const make = (kind) => ({
    async offer() {
      const { pc, relayOnly } = await newPc(kind);
      try {
        const channels = openChannels(pc, kind);
        await pc.setLocalDescription(await pc.createOffer());
        await gatherComplete(pc, gatherMs);
        const sdp = assertIceCandidates(pc.localDescription.sdp);
        return {
          sdp,
          cancel: () => pc.close(),
          finish: async (answerSdp) => {
            try {
              await pc.setRemoteDescription({ type: "answer", sdp: stripInvalidCandidates(answerSdp) });
              return await finishLink(pc, channels, kind, relayOnly);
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
      const { pc, relayOnly } = await newPc(kind);
      try {
        const channels = openChannels(pc, kind);
        await pc.setRemoteDescription({ type: "offer", sdp: stripInvalidCandidates(offerSdp) });
        await pc.setLocalDescription(await pc.createAnswer());
        await gatherComplete(pc, gatherMs);
        const sdp = assertIceCandidates(pc.localDescription.sdp);
        const done = finishLink(pc, channels, kind, relayOnly);
        done.catch(() => pc.close());
        return kind === "mesh"
          ? { sdp, link: done }
          : { sdp, channels: done, cancel: () => pc.close() };
      } catch (error) {
        pc.close();
        throw error;
      }
    }
  });

  return { mesh: make("mesh"), game: make("game") };
}
