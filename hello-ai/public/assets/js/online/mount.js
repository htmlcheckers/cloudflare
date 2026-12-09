// Controls, opponent bar and mounting a stored or new game onto them (REVIEW §3.3).
import { OnlineControls } from "../ui/online-controls.js";
import { buildResumeUrl, setGameHash } from "../services/game-url.js";
import { opposite, randomSecret } from "./util.js";

/**
 * Builds the controls and the mount helpers for a remote game.
 */
export function createMountOps({ state, store, session, center, i18n, opponentBar, locationRef, historyRef, clipboard, onGameStarted }) {
  async function copyResumeLink() {
    if (!state.gameId) return null;
    const record = store.get(state.gameId);
    if (!record) return null;
    let secret = record.seatSecret;
    if (!secret) {
      secret = randomSecret();
      store.save({ ...record, seatSecret: secret });
    }
    const url = buildResumeUrl({ id: state.gameId, secret }, locationRef);
    try {
      if (!clipboard || typeof clipboard.writeText !== "function") throw new Error("no clipboard");
      await clipboard.writeText(url);
      return { copied: true, url };
    } catch {
      return { copied: false, url };
    }
  }

  function leaveAndContinueLater(remote) {
    if (remote && typeof remote.flushOutbox === "function") remote.flushOutbox();
    if (state.controls) state.controls.setNotice("onlineLeaveContinued");
  }

  /** Controls and opponent bar for a remote: the one place that builds OnlineControls (REVIEW §3.3). */
  function mountControls(remote, { opponentName, myColor, playerName }) {
    if (state.controls) state.controls.dispose();
    state.remote = remote;
    state.controls = new OnlineControls({
      container: center,
      i18n,
      remote,
      onCopyResume: copyResumeLink,
      onLeaveLater: () => leaveAndContinueLater(remote)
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
  function mountGame(record, remote, { opponentName, myName }) {
    state.gameId = record.id;
    mountControls(remote, { opponentName, myColor: record.myColor, playerName: myName });
    setGameHash(record.id, { locationRef, historyRef });
    session.restore({ ruleset: record.ruleset, humanColor: record.myColor, log: record.log, macs: record.macs, opponent: remote });
    onGameStarted();
  }

  function installRemoteControls(remote, { peerName, myColor, playerName = state.name }) {
    mountControls(remote, { opponentName: peerName, myColor, playerName });
  }

  return { mountControls, mountGame, installRemoteControls };
}
