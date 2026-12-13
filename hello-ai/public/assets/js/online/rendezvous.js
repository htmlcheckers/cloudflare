// Game rendezvous: the live link to the room, snapshots applied to the local game, and the peer connection (REVIEW §3.3).
import { GameRendezvous } from "../net/game-rendezvous.js";
import { clock } from "./util.js";
import { withdrawHosted } from "./hosting.js";

/**
 * Builds the rendezvous helpers. `createRemoteOpponent`, `installRemoteControls` and `startPeerChat`
 * come from the remote and mount factories.
 */
export function createRendezvousOps({ state, session, store, opponentBar, view, rendezvousOptions, createRemoteOpponent, installRemoteControls, startPeerChat }) {

  /**
   * RESUMABLE_GAMES_PLAN §7 Conflict: stop the live link and move intake, overwrite nothing,
   * push nothing. The player sees the notice; the game stays on screen.
   */
  function freezeOnConflict() {
    if (state.rendezvous) state.rendezvous.stop();
    session.freeze("conflict");
    if (state.controls) state.controls.setNotice("onlineResumeConflict");
  }

  function applyRendezvousSnapshot(snapshot) {
    // The joiner's name shows once seated; the invite leaves the header with the seat.
    if (snapshot.peer && snapshot.peer.name) opponentBar.setOpponentName(snapshot.peer.name);
    else if (snapshot.status === "waiting") opponentBar.setSeatOpen(true);
    if (snapshot.peer && state.hostRoom) withdrawHosted({ state }).catch(() => {});
    if (snapshot.status === "playing") view.hide();
    if (snapshot.status === "over") {
      if (session.status === "playing") {
        const result = snapshot.result || {};
        session.finish(result.winnerColor == null ? null : result.winnerColor === session.humanColor ? "player" : "computer", result.reason || "over");
      }
      return;
    }

    for (const step of snapshot.tail || []) {
      const currentRev = session.snapshot().rev;
      if (step.rev <= currentRev) {
        // A step already held must be the same move; a different one is a conflict (§7).
        const held = session.log[step.rev - 1];
        if (!held || held[0] !== step.from || held[1] !== step.to) return freezeOnConflict();
        continue;
      }
      // A gap of more than one turn is not composable (§7 "more than one turn missing").
      if (step.rev !== currentRev + 1) return freezeOnConflict();
      const applied = session.applyOpponentMove(step.from, step.to, step.mac || "");
      if (!applied.valid) return freezeOnConflict();
    }

    const currentRev = session.snapshot().rev;
    if (snapshot.rev > currentRev) return;
    if (snapshot.rev === currentRev && snapshot.notation && snapshot.notation !== session.state.toNotation()) {
      return freezeOnConflict();
    }
    const record = state.gameId && store.get(state.gameId);
    if (record && snapshot.rev > record.serverRev) {
      store.save({ ...record, serverRev: snapshot.rev });
    }
  }

  function startRendezvous(record, seat, context, snapshot = null, initialNotice = "") {
    if (state.rendezvous) state.rendezvous.stop();
    const rendezvous = new GameRendezvous({
      ...rendezvousOptions,
      games: state.games,
      suite: context.suite,
      identity: context.identity,
      connector: context.connector,
      api: context.client,
      wsEnabled: context.wsEnabled === true,
      id: record.id,
      seat,
      secret: record.seatSecret,
      clock: { now: () => context.client.now(), after: (ms, fn) => clock.after(ms, fn) },
      getHaveRev: () => session.snapshot().rev,
      onSnapshot: applyRendezvousSnapshot,
      onStatus: (status) => {
        // The room is gone: take a still-listed public invite off the lobby so nobody claims it.
        if (status === "expired" && state.hostRoom) withdrawHosted({ state }).catch((error) => console.warn("Withdraw failed:", error));
        const presence = {
          "waiting-opponent": "disconnected",
          "connecting-peer": "reconnecting",
          connected: "connected",
          expired: "disconnected"
        }[status];
        if (presence) opponentBar.setPresence(presence);
        if (!state.controls) return;
        if (status === "waiting-opponent" && initialNotice) return;
        const notice = {
          "waiting-opponent": "onlineResumeWaiting",
          "connecting-peer": "onlineResumeConnecting",
          connected: "",
          offline: "onlineResumeOffline",
          expired: "onlineInviteExpired"
        }[status];
        if (notice !== undefined) state.controls.setNotice(notice);
      },
      onConnected: ({ channels, peer }) => {
        if (session.status !== "playing") {
          channels.close();
          return;
        }
        const peerName = peer.name && peer.name !== "Opponent"
          ? peer.name
          : record.opponentName || "Opponent";
        const current = store.get(record.id);
        if (current && (current.seatOpen || peerName !== record.opponentName)) {
          store.save({ ...current, opponentName: peerName, seatOpen: false });
        }
        const remote = createRemoteOpponent({
          channel: channels.game,
          peerName,
          getRecord: () => store.get(state.gameId)
        });
        installRemoteControls(remote, {
          peerName,
          myColor: record.myColor,
          playerName: record.myName || state.name
        });
        session.replaceOpponent(remote);
        remote.flushOutbox();
        startPeerChat(channels, peerName);
      },
      onError: (error) => {
        console.warn("Game rendezvous failed:", error);
        if (state.hideIp && state.controls) state.controls.setNotice("onlineRelayFailed");
      }
    });
    state.rendezvous = rendezvous;
    rendezvous.start(snapshot).catch((error) => console.warn("Game rendezvous failed:", error));
  }

  return { startRendezvous, freezeOnConflict };
}
