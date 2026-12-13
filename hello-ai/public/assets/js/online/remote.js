// Remote opponent: the move, draw and rematch channel for one online game, and the offline stand-in (REVIEW §3.3).
import { MoveOutbox } from "../app/move-outbox.js";
import { RemoteOpponent } from "../app/remote-opponent.js";
import { pendingPushSteps } from "../app/resume.js";
import { PeerChatController } from "../chat/peer-chat-controller.js";
import { mac as makeMoveMac } from "../net/crypto-suite.js";

/**
 * Builds the remote opponent objects. `rematch` holds the rematch handlers from createRematchOps.
 */
export function createRemoteOps({ state, store, session, opponentBar, panel, i18n, rematch }) {
  const { trackRematch, startRematch, handleRematchReady, handleRematchStart } = rematch;

  function readPendingMoves(gameId) {
    return pendingPushSteps(store.get(gameId));
  }

  async function pushOnlineMoves(gameId, seat, secret) {
    const record = store.get(gameId);
    if (!record || !Array.isArray(record.log) || !Array.isArray(record.macs)) {
      throw new Error("complete local game log is unavailable");
    }
    const fullLog = record.log.map((step, index) => ({
      from: Array.isArray(step) ? step[0] : step.from,
      to: Array.isArray(step) ? step[1] : step.to,
      mac: record.macs[index] || ""
    }));
    return state.games.push(gameId, {
      seat,
      secret,
      baseRev: 0,
      steps: fullLog,
      replace: true,
      status: record.status,
      result: record.result
    });
  }

  function markMovesDelivered(gameId, rev, response, source) {
    store.markDelivered(gameId, rev);
    if (source === "server" && response) {
      const latest = store.get(gameId);
      if (latest) store.save({ ...latest, serverRev: Math.max(latest.serverRev, response.rev || rev) });
    }
  }

  function createRemoteOpponent({ channel, peerName, getRecord = () => store.get(state.gameId) }) {
    const currentRecord = () => {
      const record = getRecord();
      if (!record || typeof record.id !== "string" || typeof record.seatSecret !== "string" || !record.seatSecret) {
        throw new Error("game record is unavailable");
      }
      return record;
    };
    const remote = new RemoteOpponent({
      channel,
      name: state.name,
      game: {
        get gameId() {
          const record = getRecord();
          return state.rematchSetup?.id || (record && record.id) || state.gameId;
        }
      },
      moveMac: async (rev, from, to) => {
        const record = currentRecord();
        const value = await makeMoveMac(record.seatSecret, record.id, rev, from, to);
        store.setMoveMac(record.id, rev, value);
        return value;
      },
      pushMoves: (steps) => {
        if (!state.games) throw new Error("game server is unavailable");
        const record = currentRecord();
        return pushOnlineMoves(record.id, record.myColor, record.seatSecret);
      },
      getPendingMoves: () => readPendingMoves(currentRecord().id),
      markDelivered: (rev, response, source) => markMovesDelivered(currentRecord().id, rev, response, source),
      onMovePending: () => {
        if (state.controls) state.controls.setNotice(state.connectivity?.isOffline
          ? "onlineYouAreOffline"
          : "onlineMovePending");
      },
      scheduler: (ms, fn) => session.schedule(ms, fn),
      onEvent: (event) => {
        if (event.type === "disconnected" && state.rendezvous) state.rendezvous.connectionLost();
        if (event.type === "reconnected" && state.rendezvous) state.rendezvous.connectionRestored();
        if (event.type === "hello" && typeof event.name === "string" && event.name) {
          const record = getRecord();
          if (record && record.opponentName !== event.name) {
            store.save({ ...record, opponentName: event.name, seatOpen: false });
          }
        }
        if (state.controls) state.controls.handle(event);
        opponentBar.handleEvent(event);
        trackRematch(event);
        if (event.type === "rematch-agreed") startRematch();
        if (event.type === "rematch-ready") handleRematchReady(event);
        if (event.type === "rematch-start") handleRematchStart(event);
      }
    });
    remote.peerName = peerName || "Opponent";
    return remote;
  }

  function createOfflineRemote(record) {
    const { id: gameId, myColor, seatSecret } = record;
    let macChain = Promise.resolve();
    const postSeatEvent = (event) => {
      if (!state.games) return Promise.reject(new Error("game server is unavailable"));
      return state.games.event(gameId, { seat: myColor, secret: seatSecret, ...event });
    };
    const failNotice = () => { if (state.controls) state.controls.setNotice("onlineFailed"); };
    const outbox = new MoveOutbox({
      send: () => { throw new Error("peer is not connected"); },
      push: (steps) => {
        if (!state.games) throw new Error("game server is unavailable");
        return pushOnlineMoves(gameId, myColor, seatSecret);
      },
      pending: () => readPendingMoves(gameId),
      delivered: (rev, response, source) => markMovesDelivered(gameId, rev, response, source),
      onPending: () => {
        if (state.controls) state.controls.setNotice(state.connectivity?.isOffline
          ? "onlineYouAreOffline"
          : "onlineMovePending");
      },
      schedule: (ms, fn) => session.schedule(ms, fn)
    });
    return {
      kind: "remote",
      peerName: record.opponentName || "Opponent",
      attach() {},
      onGameStart() {},
      onTurnStart() {},
      onLocalMove({ from, to }) {
        const rev = session.state.revision;
        macChain = macChain.then(async () => {
          let moveMac = "";
          try { moveMac = await makeMoveMac(seatSecret, gameId, rev, from, to) || ""; } catch {}
          if (moveMac) store.setMoveMac(gameId, rev, moveMac);
          outbox.sendMove({ rev, from, to, mac: moveMac }, {});
        }).catch(() => {});
      },
      flushOutbox: () => outbox.flush(),
      dispose: () => outbox.close(),
      resign() {
        session.finish("computer", "resign");
      },
      // Draw offers are persisted on the server, so an opponent who resumes later sees the question.
      offerDraw() {
        postSeatEvent({ type: "draw", action: "offer" }).catch(() => failNotice());
      },
      answerDraw(accept) {
        postSeatEvent({ type: "draw", action: accept ? "accept" : "decline" })
          .then(() => { if (accept) session.finish(null, "draw"); })
          .catch(() => failNotice());
      },
      offerRematch() {},
      answerRematch() {}
    };
  }

  // One chat controller per game: a reconnect re-attaches the new channel and keeps the conversation (REVIEW §2.5).
  function startPeerChat(channels, peerName) {
    if (!state.chat) state.chat = new PeerChatController({ panel, i18n });
    state.chat.start({ channel: channels.chat, peerName });
    state.chat.setPresence(opponentBar.connectionState);
  }

  return { createRemoteOpponent, createOfflineRemote, startPeerChat };
}
