// Rematch: agreement, the rematch seats and the new room (REVIEW §3.3).
import { inviteSecretHash } from "../net/games-client.js";
import { setGameHash } from "../services/game-url.js";
import { opposite, randomGameId, randomSecret } from "./util.js";

/**
 * Rematch flow. `startRendezvous` is the rendezvous entry point owned by online.js.
 */
export function createRematchOps({ state, session, store, opponentBar, i18n, presenter, locationRef, historyRef, ensureGameContext, createGamesClient, startRendezvous }) {
  const resetRematch = () => {
    state.rematchRequested = false;
    state.rematchIncoming = false;
  };

  /** Shows a failed rematch in the game-over dialog and frees its button. */
  function showRematchFailed() {
    resetRematch();
    if (state.controls) state.controls.setNotice("rematchFailed");
    if (presenter) {
      presenter.setGameOverNotice(i18n.t("rematchFailed"));
      presenter.setRematchLabel("");
      presenter.disableRematch(false);
    }
  }

  /** A rematch that cannot finish: forget its seats and tell the peer, so neither side waits forever. */
  function abortRematch(setup) {
    if (state.rematchSetup !== setup) return;
    state.rematchSetup = null;
    if (state.remote) state.remote.answerRematch(false);
    showRematchFailed();
  }

  /** Mirror rematch events into the game-over dialog (the overlay hides #online-controls). */
  function trackRematch(event) {
    if (event.type === "rematch-offer" && !state.rematchRequested) {
      state.rematchIncoming = true;
      if (presenter) {
        presenter.setGameOverNotice(i18n.t("rematchOffered"));
        presenter.setRematchLabel(i18n.t("drawAccept"));
        presenter.disableRematch(false);
      }
    } else if (event.type === "disconnected" && (state.rematchRequested || state.rematchIncoming || state.rematchSetup)) {
      // A drop voids an offer that was cut off, and a rematch whose rooms were not yet linked. Free the button.
      state.rematchSetup = null;
      showRematchFailed();
    } else if (event.type === "rematch-declined") {
      state.rematchSetup = null;
      resetRematch();
      if (presenter) {
        presenter.setGameOverNotice(i18n.t("rematchDeclined"));
        presenter.setRematchLabel("");
        presenter.disableRematch(false);
      }
    }
  }

  function startRematch() {
    // The game-over overlay exists only after the last game ended, so a setup still here is stale: replace it.
    state.rematchSetup = null;
    presenter?.closeGameOver();
    resetRematch();
    opponentBar.resetConnection();
    state.controls.setNotice("");
    state.controls.showIdle();
    const nextColor = opposite(session.humanColor);
    session.configure({ humanColor: nextColor });
    const setup = {
      color: nextColor,
      id: nextColor === "white" ? randomGameId() : null,
      seatSecret: randomSecret(),
      seatHash: null,
      peerHash: null,
      creating: false
    };
    state.rematchSetup = setup;
    inviteSecretHash(setup.seatSecret).then((seatHash) => {
      if (state.rematchSetup !== setup) return;
      setup.seatHash = seatHash;
      state.remote.sendRematchReady({ seatHash, gameId: setup.id || undefined });
      maybeCreateRematchRoom(setup);
    }).catch((error) => {
      console.warn("Could not prepare rematch:", error);
      abortRematch(setup);
    });
  }

  function handleRematchReady(event) {
    const setup = state.rematchSetup;
    if (!setup || !/^[A-Za-z0-9_-]{16,128}$/.test(event.seatHash || "")) return;
    setup.peerHash = event.seatHash;
    if (setup.color === "black" && !setup.id && /^[A-Za-z0-9_-]{8,64}$/.test(event.gameId || "")) {
      setup.id = event.gameId;
    }
    maybeCreateRematchRoom(setup);
  }

  function maybeCreateRematchRoom(setup) {
    if (state.rematchSetup !== setup || setup.color !== "white" || setup.creating || !setup.id || !setup.seatHash || !setup.peerHash) return;
    setup.creating = true;
    (async () => {
      const context = await ensureGameContext();
      state.games = createGamesClient(context);
      await state.games.create({
        id: setup.id,
        ruleset: session.ruleset,
        mode: "live",
        seats: {
          white: { name: state.name, secret: setup.seatSecret, cert: context.identity.cert },
          black: { name: state.remote?.peerName || "Opponent", secretHash: setup.peerHash }
        }
      });
      state.remote.sendRematchStart(setup.id);
      finishRematch(setup, context);
    })().catch((error) => {
      console.warn("Could not create rematch room:", error);
      abortRematch(setup);
    });
  }

  function handleRematchStart(event) {
    const setup = state.rematchSetup;
    if (!setup || setup.color !== "black" || !/^[A-Za-z0-9_-]{8,64}$/.test(event.gameId || "")) return;
    if (setup.id && setup.id !== event.gameId) return;
    setup.id = event.gameId;
    if (state.gameContext) {
      finishRematch(setup, state.gameContext);
      return;
    }
    ensureGameContext().then((context) => finishRematch(setup, context)).catch((error) => {
      console.warn("Could not start rematch room:", error);
      abortRematch(setup);
    });
  }

  function finishRematch(setup, context) {
    if (state.rematchSetup !== setup || !setup.id || !setup.seatHash) return;
    state.gameId = setup.id;
    // A rematch is a new game: it gets a fresh conversation.
    if (state.chat) state.chat.dispose();
    state.chat = null;
    session.start();
    const record = store.save({
      id: setup.id,
      mode: "live",
      ruleset: session.ruleset,
      myColor: setup.color,
      myName: state.name,
      opponentName: state.remote?.peerName || "Opponent",
      seatSecret: setup.seatSecret,
      log: [],
      macs: [],
      rev: 0,
      notation: session.state.toNotation(),
      outbox: [],
      serverRev: 0,
      status: "playing",
      result: null
    }, { myTurn: setup.color === "white" }).record;
    state.rematchSetup = null;
    setGameHash(record.id, { locationRef, historyRef });
    state.games = createGamesClient(context);
    startRendezvous(record, setup.color, context);
  }

  return { resetRematch, trackRematch, startRematch, handleRematchReady, handleRematchStart };
}
