import { RemoteOpponent } from "./app/remote-opponent.js";
import { PeerChatController } from "./chat/peer-chat-controller.js";
import { BootstrapClient } from "./net/bootstrap-client.js";
import { createSuite } from "./net/crypto-suite.js";
import { OnlineNode } from "./net/node.js";
import { createRtcConnectors } from "./net/peer-link.js";
import { sanitizeName } from "./net/protocol.js";
import { LobbyView } from "./ui/lobby-view.js";
import { OpponentBar } from "./ui/opponent-bar.js";
import { OnlineControls } from "./ui/online-controls.js";

const clock = {
  now: () => Date.now(),
  after(ms, fn) {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  }
};
const opposite = (color) => (color === "white" ? "black" : "white");

/**
 * Online play wiring (composition of the lobby, the mesh node and the game).
 * Returns null when this browser cannot do it (no WebRTC or WebCrypto).
 */
export function createOnline({
  doc = globalThis.document,
  config = {},
  session,
  bus,
  i18n,
  panel,
  gameEl,
  center,
  storage,
  fetchImpl = (...args) => globalThis.fetch(...args),
  RTC = globalThis.RTCPeerConnection,
  locationRef = globalThis.location,
  clipboard = globalThis.navigator && globalThis.navigator.clipboard,
  share = globalThis.navigator && typeof globalThis.navigator.share === "function" ? (data) => globalThis.navigator.share(data) : null,
  presenter = null,
  onGameStarted = () => {},
  getTurnstileToken = null,
  nodeOptions = {}
}) {
  if (!RTC || !globalThis.crypto || !globalThis.crypto.subtle) return null;

  const state = {
    node: null,
    remote: null,
    controls: null,
    hostId: null,
    onBack: () => {},
    name: sanitizeName(storage ? storage.get("onlineName", "") : "", "Player"),
    visibilityHandler: null,
    rematchRequested: false,
    rematchIncoming: false,
    opponentBar: null,
    lastConnection: null,
    client: null,
    hideIp: false,
    turnAvailable: false
  };
  const opponentBar = new OpponentBar({
    container: center,
    i18n,
    onClaimWin: () => state.remote && state.remote.claimAbandon()
  });
  state.opponentBar = opponentBar;
  if (presenter) presenter.setOpponentBar(opponentBar);

  const run = async (task, errorKey) => {
    view.setError(null);
    view.setBusy(true);
    try {
      return await task();
    } catch (error) {
      view.setError(typeof errorKey === "function" ? errorKey(error) : errorKey);
      return undefined;
    } finally {
      view.setBusy(false);
    }
  };

  async function ensureNode() {
    if (state.node && ["connecting", "seed", "online"].includes(state.node.state)) return state.node;
    const client = new BootstrapClient({ fetchImpl, base: config.apiBase || "", getTurnstileToken, turnForMesh: config.turnForMesh === true });
    state.client = client;
    state.turnAvailable = false;
    state.hideIp = false;
    view.setHideIpAvailable(false);
    view.setHideIp(false);
    let pub;
    try {
      ({ pub } = await client.keys());
    } catch (error) {
      view.setStatus({ state: "failed" });
      throw error;
    }
    const node = new OnlineNode({
      suite: createSuite({ serverPublicJwk: pub }),
      api: client,
      connectors: createRtcConnectors({
        getIceServers: (kind) => client.iceServers(kind),
        getIceTransportPolicy: (kind) => kind === "game" && state.hideIp ? "relay" : "all",
        onConnectionInfo: (info) => {
          state.lastConnection = info;
          console.info("Online ICE connection", info);
        },
        RTCPeerConnectionCtor: RTC
      }),
      clock,
      name: state.name,
      visible: () => doc.visibilityState !== "hidden",
      onListings: (listings) => view.setListings(listings, node.id),
      onStatus: (status) => view.setStatus(status),
      onGame: (game) => startGame(game),
      ...nodeOptions
    });
    if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
    state.visibilityHandler = () => node.setVisible(doc.visibilityState !== "hidden");
    doc.addEventListener("visibilitychange", state.visibilityHandler);
    state.node = node;
    await node.start();
    const servers = await client.iceServers("game");
    state.turnAvailable = servers.some((server) => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      return urls.some((url) => typeof url === "string" && (url.startsWith("turn:") || url.startsWith("turns:")));
    });
    state.hideIp = state.turnAvailable;
    view.setHideIpAvailable(state.turnAvailable);
    view.setHideIp(state.hideIp);
    return node;
  }

  function inviteFrom(text) {
    const at = text.indexOf("#join=");
    return decodeURIComponent(at >= 0 ? text.slice(at + 6) : text);
  }

  const actions = {
    onHideIp(enabled) {
      state.hideIp = state.turnAvailable && Boolean(enabled);
      view.setHideIp(state.hideIp);
    },
    onName(name) {
      state.name = sanitizeName(name, "Player");
      if (storage) storage.set("onlineName", state.name);
      if (state.node) state.node.name = state.name;
    },
    onHost: ({ ruleset, color, visibility }) =>
      run(async () => {
        const node = await ensureNode();
        const { id, invite } = await node.hostGame({ ruleset, color, visibility });
        state.hostId = id;
        const link = invite ? `${locationRef.origin}${locationRef.pathname}#join=${encodeURIComponent(invite)}` : null;
        view.setWaiting(true, link);
      }, "onlineFailed"),
    async onCancelHost() {
      if (state.node && state.hostId) await state.node.withdraw(state.hostId);
      state.hostId = null;
      view.setWaiting(false);
    },
    onWaitingTimeout: () =>
      run(async () => {
        if (state.node && state.hostId) await state.node.withdraw(state.hostId);
        state.hostId = null;
        view.setWaiting(false);
        view.setNotice("onlineHostingTimedOut");
      }, "onlineFailed"),
    onQuickMatch: (ruleset) =>
      run(async () => (await ensureNode()).quickMatch({ ruleset }), (error) => (error.message === "none-available" ? "onlineNoMatch" : "onlineFailed")),
    async onJoin(listing) {
      view.setJoining(listing.key);
      try {
        await run(async () => (await ensureNode()).joinListing({ owner: listing.owner, id: listing.id }), "onlineGameTaken");
      } finally {
        view.setJoining(null);
      }
    },
    onJoinInvite: (text) =>
      run(async () => (await ensureNode()).joinInvite(inviteFrom(text)), "onlineGameTaken"),
    onRetry: () =>
      run(async () => {
        if (state.node) state.node.stop();
        if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
        state.visibilityHandler = null;
        state.node = null;
        state.hostId = null;
        view.setWaiting(false);
        await ensureNode();
      }, "onlineFailed"),
    async onCopy(url) {
      try {
        if (!clipboard || typeof clipboard.writeText !== "function") throw new Error("no clipboard");
        await clipboard.writeText(url);
        view.setNotice("onlineLinkCopied");
      } catch {
        view.selectInviteField();
        view.setNotice("onlineCopyManual");
      }
    },
    async onShare(url) {
      if (!share) return;
      try {
        await share({ url, title: i18n.t("title") });
      } catch {
        /* cancelled by the player: nothing to report */
      }
    },
    onBack() {
      if (state.node) state.node.stop();
      state.node = null;
      view.hide();
      state.onBack();
    }
  };

  const view = new LobbyView({ gameEl, i18n, actions, name: state.name, canShare: Boolean(share), storage });

  const resetRematch = () => {
    state.rematchRequested = false;
    state.rematchIncoming = false;
  };

  /** Mirror rematch events into the game-over dialog (the overlay hides #online-controls). */
  function trackRematch(event) {
    if (event.type === "rematch-offer" && !state.rematchRequested) {
      state.rematchIncoming = true;
      if (presenter) {
        presenter.setGameOverNotice(i18n.t("rematchOffered"));
        presenter.setRematchLabel(i18n.t("drawAccept"));
        presenter.disableRematch(false);
      }
    } else if (event.type === "rematch-declined") {
      resetRematch();
      if (presenter) {
        presenter.setGameOverNotice(i18n.t("rematchDeclined"));
        presenter.setRematchLabel("");
        presenter.disableRematch(false);
      }
    }
  }

  function startGame(game) {
    resetRematch();
    view.hide();
    if (state.controls) state.controls.dispose();
    const remote = new RemoteOpponent({
      channel: game.channels.game,
      name: state.name,
      onEvent: (event) => {
        if (state.controls) state.controls.handle(event);
        opponentBar.handleEvent(event);
        trackRematch(event);
        if (event.type === "rematch-agreed") startRematch();
      }
    });
    remote.peerName = game.peerName;
    state.remote = remote;
    state.controls = new OnlineControls({ container: center, i18n, remote });
    opponentBar.show({
      name: game.peerName,
      color: opposite(game.color),
      playerName: state.name,
      playerColor: game.color,
      actions: state.controls.root
    });
    session.configure({ ruleset: game.ruleset, humanColor: game.color, opponent: remote });
    session.start();
    new PeerChatController({ panel, i18n, doc }).start({ channel: game.channels.chat, peerName: game.peerName });
    onGameStarted();
  }

  function startRematch() {
    const overlay = gameEl.querySelector("#game-over");
    if (overlay) overlay.remove();
    resetRematch();
    opponentBar.resetConnection();
    state.controls.setNotice("");
    state.controls.showIdle();
    session.configure({ humanColor: opposite(session.humanColor) });
    session.start();
  }

  bus.on("game:over", () => {
    if (state.controls && session.opponentKind === "remote") state.controls.gameOver();
  });

  return {
    open({ onBack = () => {} } = {}) {
      state.onBack = onBack;
      view.show();
      view.setStatus({ state: "connecting" });
      const pending = locationRef && locationRef.hash && locationRef.hash.startsWith("#join=") ? locationRef.hash : null;
      if (pending) view.setNotice("onlineJoiningInvite");
      let joining = false;
      return run(async () => {
        const node = await ensureNode();
        if (pending) {
          locationRef.hash = "";
          joining = true;
          await node.joinInvite(inviteFrom(pending));
        }
      }, () => (joining ? "onlineGameTaken" : "onlineFailed"));
    },
    /** Rematch button of the game-over dialog during an online game. */
    rematch() {
      if (!state.remote) return;
      state.controls.setNotice("rematchWaiting");
      if (presenter) {
        presenter.setGameOverNotice(i18n.t("rematchWaiting"));
        presenter.disableRematch(true);
      }
      if (state.rematchIncoming) {
        state.remote.answerRematch(true); // the opponent asked first: this is "Accept"
      } else {
        state.rematchRequested = true;
        state.remote.offerRematch();
      }
    },
    /** Leave the lobby and release every timer and connection. */
    stop() {
      if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
      if (state.node) state.node.stop();
      if (presenter) presenter.setOpponentBar(null);
      opponentBar.dispose();
      state.node = null;
    },
    get active() {
      return session.opponentKind === "remote";
    }
  };
}
