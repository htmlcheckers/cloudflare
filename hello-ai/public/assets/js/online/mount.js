// Controls, opponent bar and mounting a stored or new game onto them (REVIEW §3.3).
import { OnlineControls } from "../ui/online-controls.js";
import { setGameHash } from "../services/game-url.js";
import { opposite } from "./util.js";

/**
 * Builds the controls and the mount helpers for a remote game.
 */
export function createMountOps({ state, session, center, i18n, opponentBar, locationRef, historyRef, onGameStarted }) {
  /** Controls and opponent bar for a remote: the one place that builds OnlineControls (REVIEW §3.3). */
  function mountControls(remote, { opponentName, myColor, playerName, seatOpen = false }) {
    if (state.controls) state.controls.dispose();
    state.remote = remote;
    state.controls = new OnlineControls({
      container: center,
      i18n,
      remote
    });
    opponentBar.show({
      name: opponentName,
      color: opposite(myColor),
      playerName,
      playerColor: myColor,
      actions: state.controls.root
    });
  }

  /** Mount a stored game (record: id, ruleset, myColor, log, macs) and restore the session onto it. */
  function mountGame(record, remote, { opponentName, myName, seatOpen = false }) {
    state.gameId = record.id;
    mountControls(remote, { opponentName, myColor: record.myColor, playerName: myName, seatOpen });
    setGameHash(record.id, { locationRef, historyRef });
    session.restore({ ruleset: record.ruleset, humanColor: record.myColor, log: record.log, macs: record.macs, opponent: remote });
    onGameStarted();
  }

  function installRemoteControls(remote, { peerName, myColor, playerName = state.name }) {
    mountControls(remote, { opponentName: peerName, myColor, playerName });
  }

  return { mountControls, mountGame, installRemoteControls };
}
