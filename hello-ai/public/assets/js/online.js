import { createConnectivity } from "./app/connectivity.js";
import { sanitizeName } from "./net/protocol.js";
import { createGameStore } from "./services/game-store.js";
import { clearGameHash } from "./services/game-url.js";
import { clearInviteHash, createPendingInviteStore, inviteErrorKey, parseJoinRoute } from "./online/invite.js";
import { createSessionOps } from "./online/session.js";
import { createRematchOps } from "./online/rematch.js";
import { createRemoteOps } from "./online/remote.js";
import { createMountOps } from "./online/mount.js";
import { createRendezvousOps } from "./online/rendezvous.js";
import { createHostingOps } from "./online/hosting.js";
import { createJoinOps } from "./online/joining.js";
import { createResumeOps } from "./online/resume.js";
import { LobbyView } from "./ui/lobby-view.js";
import { OpponentBar } from "./ui/opponent-bar.js";

// After this seat confirmed a finished game, ask the server again this often until the peer confirms.
const FINISHED_CONFIRM_RETRY_MS = 5 * 60 * 1000;
const LISTINGS_REFRESH_MS = 20 * 1000;
// The server keeps a confirmed room for 24 h (CONFIRMED_RETENTION_MS); no point asking longer.
const FINISHED_CONFIRM_MAX_MS = 24 * 3600 * 1000;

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
  historyRef = doc && doc.defaultView && locationRef === doc.defaultView.location ? doc.defaultView.history : null,
  clipboard = globalThis.navigator && globalThis.navigator.clipboard,
  share = globalThis.navigator && typeof globalThis.navigator.share === "function" ? (data) => globalThis.navigator.share(data) : null,
  presenter = null,
  onGameStarted = () => {},
  onGameCancelled = () => {},
  getTurnstileToken = null,
  nodeOptions = {},
  rendezvousOptions = {},
  gameStore = null,
  webSocketCtor = globalThis.WebSocket
}) {
  if (!RTC || !globalThis.crypto || !globalThis.crypto.subtle) return null;

  const store = gameStore || createGameStore({ storage });
  const pendingInvite = createPendingInviteStore(doc);
  const state = {
    node: null,
    remote: null,
    controls: null,
    gameId: null,
    onBack: () => view.hide(),
    name: sanitizeName(storage ? storage.get("onlineName", "") : "", "Player"),
    visibilityHandler: null,
    pagehideHandler: null,
    flushVisibilityHandler: null,
    rematchRequested: false,
    rematchIncoming: false,
    rematchSetup: null,
    hostRoom: false,
    opponentBar: null,
    lastConnection: null,
    client: null,
    nodeStarting: null,
    resumeHandler: null,
    games: null,
    gameContext: null,
    rendezvous: null,
    openGamesWatcher: null,
    openGamesWsLive: false,
    lastListingsRestAt: 0,
    chat: null,
    hideIp: false,
    turnAvailable: false
  };
  const opponentBar = new OpponentBar({
    container: center,
    i18n,
    onPresence: (presence) => state.chat && state.chat.setPresence(presence)
  });
  state.opponentBar = opponentBar;
  if (presenter) presenter.setOpponentBar(opponentBar);

  const win = doc && doc.defaultView;
  const connectivityBanner = doc && typeof doc.createElement === "function"
    ? doc.createElement("div")
    : null;
  if (connectivityBanner) {
    connectivityBanner.className = "online-connectivity-banner";
    connectivityBanner.setAttribute("role", "status");
    connectivityBanner.setAttribute("aria-live", "polite");
    connectivityBanner.hidden = true;
  }
  if (connectivityBanner && center) center.prepend(connectivityBanner);

  const trackedFetch = (...args) => Promise.resolve()
    .then(() => fetchImpl(...args))
    .then((response) => {
      const status = Number(response && response.status) || 0;
      if (status === 408 || status === 429 || status >= 500) state.connectivity.markServerFailure();
      else state.connectivity.markRequestSuccess();
      return response;
    })
    .catch((error) => {
      state.connectivity.markRequestFailure();
      throw error;
    });

  state.connectivity = createConnectivity({
    getOnLine: () => !win?.navigator || win.navigator.onLine !== false,
    addEventListener: (type, handler) => win?.addEventListener?.(type, handler),
    removeEventListener: (type, handler) => win?.removeEventListener?.(type, handler),
    onChange: ({ state: connectivityState }) => {
      const offline = connectivityState === "offline";
      const unreachable = connectivityState === "server-unreachable";
      opponentBar.setSelfOffline(offline);
      if (state.remote && typeof state.remote.setSelfOffline === "function") state.remote.setSelfOffline(offline);
      if (connectivityBanner) {
        connectivityBanner.hidden = !offline && !unreachable;
        connectivityBanner.textContent = offline ? i18n.t("onlineYouAreOffline")
          : unreachable ? i18n.t("onlineServerUnreachable") : "";
      }
      if (offline) {
        if (state.controls) state.controls.setNotice("onlineYouAreOffline");
      } else if (state.remote && typeof state.remote.flushOutbox === "function") {
        state.remote.flushOutbox();
      }
    }
  });
  state.connectivity.start();

  // Back online, or the tab is visible again (wake from sleep): do not wait for the next timer (REVIEW §2.3).
  const recheckConnection = () => {
    if (state.rendezvous) state.rendezvous.kick();
    if (state.remote && typeof state.remote.probe === "function") state.remote.probe();
  };
  state.onlineHandler = recheckConnection;
  state.recheckVisibilityHandler = () => {
    if (doc.visibilityState === "visible") recheckConnection();
  };
  if (win && typeof win.addEventListener === "function") win.addEventListener("online", state.onlineHandler);
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", state.recheckVisibilityHandler);
  }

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

  /** Header invite (the game is already on screen): copy and share report back to the controls, not the hidden lobby. */
  const copyText = async (url) => {
    try {
      if (!clipboard || typeof clipboard.writeText !== "function") return false;
      await clipboard.writeText(url);
      return true;
    } catch {
      return false;
    }
  };
  const shareLink = async (url) => {
    if (!share) return;
    try {
      await share({ url, title: i18n.t("title") });
    } catch {
      /* cancelled by the player: nothing to report */
    }
  };

  const actions = {
    onResumeGame(id) {
      stopOpenGamesWatcher();
      view.hide();
      return state.resumeHandler ? state.resumeHandler(id) : null;
    },
    // Only an open seat can be deleted: the server cancels the room, which also takes it off the lobby.
    async onRemoveGame(id) {
      const record = store.get(id);
      if (record && record.seatSecret) {
        try {
          const games = await ensureGames();
          await games.cancel(id, { seat: record.myColor, secret: record.seatSecret });
        } catch (error) {
          if (!error || error.status !== 404) {
            view.setError("onlineCancelFailed");
            refreshMyGames();
            return;
          }
        }
      }
      store.remove(id);
      refreshMyGames();
    },
    // Lobby actions on a game in progress are recorded on the server, so an offline opponent sees them on resume.
    onAbandonGame(id) {
      return postMyGameEvent(id, { type: "resign" }).then(() => {
        refreshMyGames();
        return true;
      }, () => false);
    },
    onProposeDraw(id) {
      return postMyGameEvent(id, { type: "draw", action: "offer" }).then(() => true, () => false);
    },
    onHideIp(enabled) {
      const next = state.turnAvailable && Boolean(enabled);
      // Lobby links opened while Hide my IP was off are direct; re-form them over relay.
      if (next && !state.hideIp && state.node) state.node.closeLinks();
      state.hideIp = next;
      view.setHideIp(state.hideIp);
    },
    onName(name) {
      state.name = sanitizeName(name, "Player");
      if (storage) storage.set("onlineName", state.name);
      if (state.node) state.node.name = state.name;
    },
    // The game starts at once; the invite waits in its header until someone takes the open seat.
    // Public invites are also listed in the server index (open-list), so they stay joinable while open.
    onHost: ({ ruleset, color, visibility }) =>
      run(async () => {
        const { id, inviteSecret } = await createHostedRoom({ ruleset, color, listed: visibility !== "private" });
        // The game is mounted now: take the lobby off it so the host can play. The invite stays in the game header.
        view.hide();
        state.hostRoom = true;
        const link = `${locationRef.origin}${locationRef.pathname}#join=${encodeURIComponent(`${id}.${inviteSecret}`)}`;
        state.controls.showInvite(link, {
          canShare: Boolean(share),
          onCopy: copyText,
          onShare: shareLink,
          onCancel: () => cancelHosted().catch(() => { if (state.controls) state.controls.setNotice("onlineCancelFailed"); })
        });
      }, "onlineFailed"),
    onCancelHost: () => run(cancelHosted, "onlineCancelFailed"),
    onWaitingTimeout: () => run(cancelHosted, "onlineCancelFailed"),
    async onJoin(listing) {
      view.setJoining(listing.key);
      try {
        await run(() => claimRoomListing(listing), inviteErrorKey);
      } finally {
        view.setJoining(null);
        refreshListings();
      }
    },
    onJoinInvite: (text) =>
      run(async () => {
        const route = parseJoinRoute(text);
        if (route.version !== 2) throw new Error("bad-invite");
        return joinRoomInvite(route);
      }, (error) => inviteErrorKey(error)),
    onRetry: () =>
      run(async () => {
        const pending = pendingInvite.read();
        if (pending) {
          const route = parseJoinRoute(pending);
          if (route.version === 2) {
            await joinRoomInvite(route);
            return;
          }
        }
        if (state.node) state.node.stop();
        if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
        state.visibilityHandler = null;
        state.node = null;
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
    onShare: shareLink,
    onBack() {
      stopOpenGamesWatcher();
      if (state.node) state.node.stop();
      state.node = null;
      view.hide();
      state.onBack();
    }
  };

  const view = new LobbyView({ gameEl, i18n, actions, name: state.name, canShare: Boolean(share), storage });
  const { ensureNode, ensureGameContext, createGamesClient } = createSessionOps({
    doc, config, state, view, nodeOptions, RTC, getTurnstileToken, trackedFetch, locationRef
  });
  const { resetRematch, trackRematch, startRematch, handleRematchReady, handleRematchStart } = createRematchOps({
    state, session, store, opponentBar, i18n, presenter, locationRef, historyRef,
    ensureGameContext, createGamesClient,
    // Late-bound: the rendezvous needs the remote factory, which needs rematch.
    startRendezvous: (...args) => rendezvous.startRendezvous(...args)
  });
  const { createRemoteOpponent, createOfflineRemote, startPeerChat } = createRemoteOps({
    state, store, session, opponentBar, panel, i18n,
    rematch: { trackRematch, startRematch, handleRematchReady, handleRematchStart }
  });
  const { mountControls, mountGame, installRemoteControls } = createMountOps({
    state, session, center, i18n, opponentBar, locationRef, historyRef, onGameStarted
  });

  const rendezvous = createRendezvousOps({
    state, session, store, opponentBar, view, rendezvousOptions,
    createRemoteOpponent, installRemoteControls, startPeerChat
  });
  const { startRendezvous, freezeOnConflict } = rendezvous;
  const { createHostedRoom, cancelHosted } = createHostingOps({
    state, store, view, locationRef, historyRef, ensureGameContext, createGamesClient,
    createOfflineRemote, mountGame, startRendezvous, onGameCancelled
  });
  const { joinRoomInvite, claimRoomListing } = createJoinOps({
    state, session, store, view, pendingInvite, ensureGameContext, createGamesClient,
    createOfflineRemote, mountGame, startRendezvous, resetRematch
  });

  const { resume } = createResumeOps({
    state, session, store, view, locationRef, historyRef, ensureGameContext, createGamesClient,
    createOfflineRemote, mountGame, startRendezvous, freezeOnConflict, resetRematch
  });

  // Finished or vanished online games are not resumable, so they leave local storage as soon as the lobby sees them.
  async function ensureGames() {
    if (!state.games) {
      const context = await ensureGameContext();
      state.games = createGamesClient(context);
    }
    return state.games;
  }

  async function postMyGameEvent(id, event) {
    const record = store.get(id);
    if (!record || !record.seatSecret) throw new Error("missing seat");
    const games = await ensureGames();
    return games.event(id, { seat: record.myColor, secret: record.seatSecret, ...event });
  }

  async function refreshMyGames() {
    const listed = typeof store.list === "function" ? store.list() : null;
    const local = Array.isArray(listed)
      ? listed
      : (listed && Array.isArray(listed.kept) ? listed.kept : []);
    const remoteGames = local.filter((game) => game.opponentKind !== "computer");
    const remaining = [];
    for (const game of remoteGames) {
      if (game.status === "over") store.remove(game.id);
      else remaining.push(game);
    }
    view.setMyGames(remaining);
    // The list holds index entries without the seat secret, so the summary reads full records.
    const active = remaining
      .filter((game) => game.status === "playing")
      .map((game) => store.get(game.id))
      .filter((record) => record && record.seatSecret)
      .slice(0, 10);
    if (!active.length) return;
    if (!state.games) {
      try {
        const context = await ensureGameContext();
        state.games = createGamesClient(context);
      } catch {
        return;
      }
    }
    try {
      const summaries = await state.games.summary(active.map((game) => ({
        id: game.id,
        seat: game.myColor,
        secret: game.seatSecret
      })));
      const merged = [];
      for (const game of remaining) {
        const summary = summaries.find((item) => item.id === game.id);
        if (!summary || !summary.found) {
          // The server no longer has this room, so the local copy cannot be resumed.
          if (summary) dropRemoteGame(game.id);
          else merged.push(game);
          continue;
        }
        if (summary.status === "over") {
          dropRemoteGame(game.id, { confirm: true });
          continue;
        }
        merged.push({
          ...game,
          status: "playing",
          seatOpen: game.seatOpen === true && !summary.peer,
          myTurn: summary.status === "playing" && summary.turn === game.myColor,
          opponentName: summary.peer?.name && summary.peer.name !== "Opponent"
            ? summary.peer.name
            : game.opponentName,
          updatedAt: summary.lastMoveAt || game.updatedAt
        });
      }
      view.setMyGames(merged);
    } catch {
      view.setMyGames(remaining);
    }
  }

  // Removes a finished or vanished game from local storage. With confirm, the server is told this seat has seen the result.
  function dropRemoteGame(id, { confirm = false } = {}) {
    const record = store.get(id);
    store.remove(id);
    if (confirm && record) confirmFinishedGame(record);
  }

  function checkpointOnlineStep(entry) {
    if (session.opponentKind !== "remote" || !state.gameId) return;
    store.checkpointStep(state.gameId, entry);
  }

  if (!session.checkpoint) {
    session.checkpoint = checkpointOnlineStep;
  }

  const flushOnLeave = () => {
    store.flush();
    const record = state.gameId && store.get(state.gameId);
    if (!record || !state.games || !record.seatSecret) return;
    if (record.log.length) {
      state.games.pushOnLeave(record.id, {
        seat: record.myColor,
        secret: record.seatSecret,
        baseRev: 0,
        steps: record.log.map((step, index) => ({
          from: Array.isArray(step) ? step[0] : step.from,
          to: Array.isArray(step) ? step[1] : step.to,
          mac: record.macs[index] || ""
        })),
        replace: true,
        status: record.status,
        result: record.result
      });
    }
  };
  if (win && typeof win.addEventListener === "function") {
    state.pagehideHandler = flushOnLeave;
    win.addEventListener("pagehide", state.pagehideHandler);
  }
  if (doc && typeof doc.addEventListener === "function") {
    // A hidden tab keeps an open channel alive, so the server copy is only pushed when the channel is gone.
    state.flushVisibilityHandler = () => {
      if (doc.visibilityState !== "hidden") return;
      if (state.remote && typeof state.remote.isChannelOpen === "function" && state.remote.isChannelOpen()) {
        store.flush();
        return;
      }
      flushOnLeave();
    };
    doc.addEventListener("visibilitychange", state.flushVisibilityHandler);
  }

  bus.on("game:started", () => {
    if (session.opponentKind === "remote") stopOpenGamesWatcher();
  });

  bus.on("game:over", ({ winnerColor, reason } = {}) => {
    if (session.opponentKind !== "remote") return;
    if (state.rendezvous) state.rendezvous.stop();
    if (state.controls) state.controls.gameOver();
    const saved = state.gameId ? store.markOver(state.gameId, { winnerColor, reason }) : null;
    // markOver returns the save result ({ ok, record }); confirm needs the record itself.
    const record = saved && saved.record;
    if (record) {
      // Only my own resignation needs reporting: the winner is then the other colour.
      // The peer's resignation is reported by the peer's browser.
      const iResigned = reason === "resign" && winnerColor !== record.myColor;
      const reported = iResigned ? reportResign(record) : Promise.resolve();
      reported.then(() => confirmFinishedGame(record));
    }
    clearGameHash({ locationRef, historyRef });
  });

  // The server does not see a local resignation until it is posted, so the room would stay "playing".
  function reportResign(record) {
    if (!state.games || !record.seatSecret || !record.myColor) return Promise.resolve();
    return Promise.resolve()
      .then(() => state.games.event(record.id, { seat: record.myColor, secret: record.seatSecret, type: "resign" }))
      .catch((error) => console.warn("Resignation was not reported to the game server:", error));
  }

  // The result is on screen. Confirm so the server can delete the room once both seats confirm.
  // The local record stays until the server reports peerConfirmed or the room is gone, up to 24 h.
  function confirmFinishedGame(record) {
    if (state.stopped || !state.games || !record.seatSecret || !record.myColor) return;
    const deadline = Date.now() + FINISHED_CONFIRM_MAX_MS;
    const retry = () => {
      if (state.stopped) return;
      if (Date.now() >= deadline) return store.remove(record.id);
      const timer = setTimeout(() => {
        state.confirmTimers?.delete(timer);
        attempt();
      }, FINISHED_CONFIRM_RETRY_MS);
      state.confirmTimers ||= new Set();
      state.confirmTimers.add(timer);
    };
    const attempt = () => {
      state.games.confirm(record.id, { seat: record.myColor, secret: record.seatSecret }).then(
        (result) => {
          if (result && result.peerConfirmed) store.remove(record.id);
          else retry();
        },
        (error) => {
          // 404/410: the room is already deleted, so nothing is left to wait for.
          if (error && (error.status === 404 || error.status === 410)) store.remove(record.id);
          else retry();
        }
      );
    };
    attempt();
  }

  function applyOpenListings(open) {
    // The creator's own open games are not listed back to them; they see them under My games.
    view.setListings(open.filter((game) => !store.get(game.id)).map((game) => ({
      key: game.id,
      room: game.id,
      claim: game.claim,
      name: game.name,
      ruleset: game.ruleset,
      color: game.color
    })));
  }

  function stopOpenGamesWatcher() {
    state.openGamesWsLive = false;
    if (state.openGamesWatcher) {
      state.openGamesWatcher.close();
      state.openGamesWatcher = null;
    }
  }

  async function startOpenGamesWatcher() {
    if (state.stopped || !view.visible || config.ws !== true || state.openGamesWatcher) return false;
    if (typeof webSocketCtor !== "function") return false;
    try {
      const context = await ensureGameContext();
      if (state.stopped || !view.visible || state.openGamesWatcher) return false;
      state.openGamesWatcher = createGamesClient(context).watchOpenGames({
        WebSocketCtor: webSocketCtor,
        onListings: (open) => {
          if (state.stopped || !view.visible) return;
          applyOpenListings(open);
        },
        onState: (connected) => {
          state.openGamesWsLive = connected;
          if (!connected && !state.stopped && view.visible && Date.now() - state.lastListingsRestAt >= 2000) {
            refreshListings();
          }
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  // Open seats come from the server index, so a public invite stays joinable while its creator is offline.
  // When the open-games WebSocket is live, REST polling pauses until the socket disconnects.
  async function refreshListings() {
    if (state.stopped || state.openGamesWsLive) return;
    state.lastListingsRestAt = Date.now();
    try {
      const context = await ensureGameContext();
      const open = await createGamesClient(context).openGames();
      applyOpenListings(open);
    } catch {
      /* keep the last list; the next refresh retries */
    }
  }

  const api = {
    async ensureChatSession() {
      const context = await ensureGameContext();
      return context?.client?.freshToken?.() || context?.client?.token || null;
    },
    open({ onBack = () => {} } = {}) {
      state.stopped = false;
      state.onBack = onBack;
      view.show();
      refreshMyGames();
      if (!state.listingsTimer) state.listingsTimer = setInterval(() => { if (view.visible) refreshListings(); }, LISTINGS_REFRESH_MS);
      view.setStatus({ state: "connecting" });
      const pending = locationRef && locationRef.hash && locationRef.hash.startsWith("#join=")
        ? locationRef.hash
        : pendingInvite.read();
      if (pending) {
        pendingInvite.save(pending);
        view.setNotice("onlineJoiningInvite");
      }
      let joining = false;
      return run(async () => {
        if (pending) {
          joining = true;
          try {
            const route = parseJoinRoute(pending);
            if (route.version !== 2) throw new Error("bad-invite");
            await joinRoomInvite(route);
            pendingInvite.clear();
          } catch (error) {
            const terminal = ["taken", "closed", "forbidden", "expired", "bad-invite", "not-found"].includes(error.code)
              || ["bad-invite", "closed", "forbidden", "expired"].includes(error.message)
              || error.status === 404 || error.status === 410;
            if (terminal) {
              pendingInvite.clear();
              clearInviteHash(locationRef, historyRef);
            }
            throw error;
          }
        } else {
          await ensureNode();
          if (!(await startOpenGamesWatcher())) refreshListings();
        }
      }, (error) => joining ? inviteErrorKey(error) : "onlineFailed");
    },
    /** Rematch button of the game-over dialog during an online game. */
    rematch() {
      if (!state.remote) return;
      if (state.remote.lost) {
        // The link is down, so an offer would never arrive: say so instead of waiting for nothing.
        state.controls.setNotice("rematchFailed");
        return;
      }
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
    resume,
    /** Leave the lobby and release every timer and connection. */
    stop() {
      state.stopped = true;
      if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
      if (state.recheckVisibilityHandler) doc.removeEventListener("visibilitychange", state.recheckVisibilityHandler);
      if (state.flushVisibilityHandler) doc.removeEventListener("visibilitychange", state.flushVisibilityHandler);
      if (state.onlineHandler && win && typeof win.removeEventListener === "function") {
        win.removeEventListener("online", state.onlineHandler);
      }
      for (const timer of state.confirmTimers || []) clearTimeout(timer);
      if (state.listingsTimer) clearInterval(state.listingsTimer);
      state.listingsTimer = null;
      if (state.confirmTimers) state.confirmTimers.clear();
      if (state.pagehideHandler && win && typeof win.removeEventListener === "function") {
        win.removeEventListener("pagehide", state.pagehideHandler);
      }
      if (state.node) state.node.stop();
      stopOpenGamesWatcher();
      if (state.rendezvous) state.rendezvous.stop();
      if (state.chat) state.chat.dispose();
      if (presenter) presenter.setOpponentBar(null);
      opponentBar.dispose();
      if (state.connectivity) state.connectivity.dispose();
      if (connectivityBanner) connectivityBanner.remove();
      state.node = null;
      state.rendezvous = null;
      state.chat = null;
    },
    onCheckpoint: checkpointOnlineStep,
    gameStore: store,
    get active() {
      return session.opponentKind === "remote";
    }
  };

  state.resumeHandler = (resumeId, options = {}) => api.resume(resumeId, options);
  return api;
}
