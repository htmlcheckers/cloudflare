import { RemoteOpponent } from "./app/remote-opponent.js";
import { createConnectivity } from "./app/connectivity.js";
import { isReplayable, pendingPushSteps, reconcile } from "./app/resume.js";
import { MoveOutbox } from "./app/move-outbox.js";
import { PeerChatController } from "./chat/peer-chat-controller.js";
import { BootstrapClient } from "./net/bootstrap-client.js";
import { createSuite, mac as makeMoveMac, toB64u } from "./net/crypto-suite.js";
import { GamesClient, inviteSecretHash } from "./net/games-client.js";
import { GameRendezvous } from "./net/game-rendezvous.js";
import { OnlineNode } from "./net/node.js";
import { createRtcConnectors } from "./net/peer-link.js";
import { sanitizeName } from "./net/protocol.js";
import { createGameStore } from "./services/game-store.js";
import { buildResumeUrl, clearGameHash, parseHash, setGameHash } from "./services/game-url.js";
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
const PENDING_INVITE_KEY = "pendingInvite";
// How long a finished game stays in local storage after this seat confirmed, if the peer never confirms.
const FINISHED_CONFIRM_GRACE_MS = 60 * 1000;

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
  gameStore = null
}) {
  if (!RTC || !globalThis.crypto || !globalThis.crypto.subtle) return null;

  const store = gameStore || createGameStore({ storage });
  const randomGameId = () => {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return toB64u(bytes);
  };

  const state = {
    node: null,
    remote: null,
    controls: null,
    hostId: null,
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
      if (status === 408 || status === 429 || status >= 500) state.connectivity.markRequestFailure();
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
      opponentBar.setSelfOffline(offline);
      if (state.remote && typeof state.remote.setSelfOffline === "function") state.remote.setSelfOffline(offline);
      if (connectivityBanner) {
        connectivityBanner.hidden = !offline;
        connectivityBanner.textContent = offline ? i18n.t("onlineYouAreOffline") : "";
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
  if (win && typeof win.addEventListener === "function") win.addEventListener("online", recheckConnection);
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "visible") recheckConnection();
    });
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

  async function ensureNode() {
    if (state.node && ["connecting", "seed", "online"].includes(state.node.state)) return state.node;
    if (state.nodeStarting) return state.nodeStarting;
    state.nodeStarting = (async () => {
    const client = new BootstrapClient({ fetchImpl: trackedFetch, base: config.apiBase || "", getTurnstileToken, turnForMesh: config.turnForMesh === true });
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
    const suite = createSuite({ serverPublicJwk: pub, now: () => client.now() });
    const connectors = createRtcConnectors({
      getIceServers: (kind) => client.iceServers(kind),
      getIceTransportPolicy: (kind) => kind === "game" && state.hideIp ? "relay" : "all",
      onConnectionInfo: (info) => {
        state.lastConnection = info;
        console.info("Online ICE connection", info);
      },
      RTCPeerConnectionCtor: RTC
    });
    const node = new OnlineNode({
      suite,
      api: client,
      connectors,
      clock,
      name: state.name,
      visible: () => doc.visibilityState !== "hidden",
      onListings: (listings) => view.setListings(listings.filter((l) => l.room !== undefined), node.id),
      onStatus: (status) => view.setStatus(status),
      ...nodeOptions
    });
    if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
    state.visibilityHandler = () => node.setVisible(doc.visibilityState !== "hidden");
    doc.addEventListener("visibilitychange", state.visibilityHandler);
    state.node = node;
    await node.start();
    state.gameContext = { client, suite, identity: node.identity, connector: connectors.game };
    const servers = await client.iceServers("game");
    state.turnAvailable = servers.some((server) => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      return urls.some((url) => typeof url === "string" && (url.startsWith("turn:") || url.startsWith("turns:")));
    });
    state.hideIp = false;
    view.setHideIpAvailable(state.turnAvailable);
    view.setHideIp(state.hideIp);
    return node;
    })();
    try {
      return await state.nodeStarting;
    } finally {
      state.nodeStarting = null;
    }
  }

  async function ensureGameContext() {
    if (state.gameContext && state.gameContext.identity.cert) {
      if (await state.gameContext.suite.verifyCert(state.gameContext.identity.cert)) return state.gameContext;
      await refreshRendezvousSession(state.gameContext);
      return state.gameContext;
    }
    const client = new BootstrapClient({
      fetchImpl: trackedFetch,
      base: config.apiBase || "",
      getTurnstileToken,
      turnForMesh: config.turnForMesh === true
    });
    const { pub } = await client.keys();
    const suite = createSuite({ serverPublicJwk: pub, now: () => client.now() });
    const identity = await suite.generateIdentity();
    const sessionData = await client.session({ sp: identity.sp, ap: identity.ap });
    identity.cert = sessionData.cert;
    const certified = await suite.verifyCert(identity.cert);
    if (!certified) throw new Error("Invalid rendezvous certificate from the server");
    identity.id = certified.id;
    const connectors = createRtcConnectors({
      getIceServers: (kind) => client.iceServers(kind),
      getIceTransportPolicy: (kind) => kind === "game" && state.hideIp ? "relay" : "all",
      onConnectionInfo: (info) => {
        state.lastConnection = info;
        console.info("Online ICE connection", info);
      },
      RTCPeerConnectionCtor: RTC
    });
    state.client = client;
    state.gameContext = { client, suite, identity, connector: connectors.game };
    state.games = createGamesClient(state.gameContext);
    return state.gameContext;
  }

  async function refreshRendezvousSession(context) {
    const renewed = await context.client.session({ sp: context.identity.sp, ap: context.identity.ap });
    context.identity.cert = renewed.cert;
    const certified = await context.suite.verifyCert(context.identity.cert);
    if (!certified) throw new Error("Invalid refreshed rendezvous certificate");
    context.identity.id = certified.id;
  }

  function createGamesClient(context) {
    return new GamesClient({
      client: context.client,
      refreshSession: () => refreshRendezvousSession(context)
    });
  }

  function inviteFrom(text) {
    const at = text.indexOf("#join=");
    return decodeURIComponent(at >= 0 ? text.slice(at + 6) : text);
  }

  function parseJoinRoute(text) {
    const value = inviteFrom(String(text || ""));
    const route = parseHash(`#join=${value}`);
    return route && route.kind === "join"
      ? route
      : { kind: "join", version: 1, raw: value };
  }

  function inviteErrorKey(error) {
    if (!error) return "onlineGameTaken";
    if (error.message === "game-in-progress") return "onlineGameInProgress";
    if (error.message === "bad-invite") return "onlineInviteExpired";
    if (error.code === "taken") return "onlineGameTaken";
    if (error.code === "expired" || error.status === 410) return "onlineInviteExpired";
    if (error.code === "closed" || error.code === "forbidden") return "onlineInviteExpired";
    if (error.kind === "transient" || error.status === 408 || error.status === 429 || error.status >= 500) {
      return "onlineInviteRetrying";
    }
    if (error.code === "bad-invite" || error.code === "not-found" || error.status === 404) return "onlineInviteExpired";
    return "onlineInviteRetrying";
  }

  function getSessionStorage() {
    return doc && doc.defaultView ? doc.defaultView.sessionStorage : null;
  }

  function savePendingInvite(raw) {
    try {
      getSessionStorage()?.setItem(PENDING_INVITE_KEY, raw);
    } catch {}
  }

  function readPendingInvite() {
    try {
      return getSessionStorage()?.getItem(PENDING_INVITE_KEY) || null;
    } catch {
      return null;
    }
  }

  function clearPendingInvite() {
    try {
      getSessionStorage()?.removeItem(PENDING_INVITE_KEY);
    } catch {}
  }

  function clearInviteHash() {
    if (!locationRef) return;
    if (historyRef && typeof historyRef.replaceState === "function") {
      historyRef.replaceState(null, "", `${locationRef.pathname || "/"}${locationRef.search || ""}`);
    } else {
      locationRef.hash = "";
    }
  }

  async function joinRoomInvite(route) {
    if (session.status === "playing") throw new Error("game-in-progress");
    view.setNotice("onlineInviteConnecting");
    const context = await ensureGameContext();
    state.games = createGamesClient(context);
    const seatSecret = randomSecret();
    const joined = await state.games.join(route.id, {
      inviteSecret: route.secret,
      seatSecret,
      name: state.name,
      cert: context.identity.cert
    });
    const seat = joined.seat;
    if (seat !== "white" && seat !== "black") throw new Error("invalid-seat");
    const snapshot = await state.games.sync(route.id, {
      seat,
      secret: seatSecret,
      haveRev: 0,
      presence: { cert: context.identity.cert }
    });
    const snapshotSteps = snapshot.log || snapshot.tail || [];
    const log = snapshotSteps.map((step) => Array.isArray(step) ? [step[0], step[1]] : [step.from, step.to]);
    const macs = snapshot.macs || snapshotSteps.map((step) => step.mac || "");
    const record = store.save({
      id: route.id,
      mode: snapshot.mode || "live",
      ruleset: snapshot.ruleset || joined.game?.ruleset || "british",
      myColor: seat,
      myName: state.name,
      opponentName: snapshot.peer?.name || "Opponent",
      seatSecret,
      log,
      macs,
      rev: snapshot.rev || log.length,
      notation: snapshot.notation || "",
      outbox: [],
      serverRev: snapshot.rev || 0,
      status: snapshot.status === "over" ? "over" : "playing",
      result: snapshot.result || null
    }, { myTurn: seat === "white" }).record;

    await state.games.sync(route.id, {
      seat, secret: seatSecret, haveRev: record.rev, confirmSync: true,
      presence: { cert: context.identity.cert }
    });

    resetRematch();
    view.hide();
    const remote = createOfflineRemote(record);
    state.remote = remote;
    state.gameId = record.id;
    if (state.controls) state.controls.dispose();
    state.controls = new OnlineControls({
      container: center,
      i18n,
      remote,
      onCopyResume: copyResumeLink,
      onLeaveLater: () => leaveAndContinueLater(remote)
    });
    opponentBar.show({
      name: record.opponentName,
      color: opposite(record.myColor),
      playerName: record.myName,
      playerColor: record.myColor,
      actions: state.controls.root
    });
    setGameHash(record.id, { locationRef, historyRef });
    session.restore({ ruleset: record.ruleset, humanColor: record.myColor, log: record.log, macs: record.macs, opponent: remote });
    onGameStarted();
    clearPendingInvite();
    startRendezvous(record, seat, context, snapshot);
    return { ok: true, id: record.id };
  }

  const actions = {
    onResumeGame(id) {
      view.hide();
      return state.resumeHandler ? state.resumeHandler(id) : null;
    },
    onRemoveGame(id) {
      store.remove(id);
      refreshMyGames();
    },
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
        if (visibility === "private") {
          const { id, inviteSecret } = await createHostedRoom({ ruleset, color });
          state.hostRoom = true;
          const link = `${locationRef.origin}${locationRef.pathname}#join=${encodeURIComponent(`${id}.${inviteSecret}`)}`;
          view.setWaiting(true, link);
          return;
        }
        // Public: the seat is claimed through the server room; the mesh listing only names the room.
        const node = await ensureNode();
        const { id, inviteSecret } = await createHostedRoom({ ruleset, color });
        state.hostRoom = true;
        const listing = await node.hostGame({ ruleset, color, room: { id, claim: inviteSecret } });
        state.hostId = listing.id;
        view.setWaiting(true, null);
      }, "onlineFailed"),
    onCancelHost: () => run(cancelHosted, "onlineCancelFailed"),
    onWaitingTimeout: () => run(cancelHosted, "onlineCancelFailed"),
    onQuickMatch: (ruleset) =>
      run(async () => (await ensureNode()).quickMatch({ ruleset, joinRoom: claimRoomListing }), (error) => (error.message === "none-available" ? "onlineNoMatch" : "onlineFailed")),
    async onJoin(listing) {
      view.setJoining(listing.key);
      try {
        await run(() => claimRoomListing(listing), inviteErrorKey);
      } finally {
        view.setJoining(null);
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
        const pending = readPendingInvite();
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

  async function refreshMyGames() {
    const listed = typeof store.list === "function" ? store.list() : null;
    const local = Array.isArray(listed)
      ? listed
      : (listed && Array.isArray(listed.kept) ? listed.kept : []);
    view.setMyGames(local);
    const active = local.filter((game) => game.status === "playing").slice(0, 10);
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
      const merged = local.map((game) => {
        const summary = summaries.find((item) => item.id === game.id);
        if (!summary || !summary.found) return game;
        return {
          ...game,
          status: summary.status === "over" ? "over" : "playing",
          myTurn: summary.status === "playing" && summary.turn === game.myColor,
          opponentName: summary.peer?.name || game.opponentName,
          updatedAt: summary.lastMoveAt || game.updatedAt
        };
      });
      view.setMyGames(merged);
    } catch {
      view.setMyGames(local);
    }
  }

  function showResumeNotice(key) {
    if (!view.visible) view.show();
    view.setNotice(key);
  }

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
    state.flushVisibilityHandler = () => {
      if (doc.visibilityState === "hidden") flushOnLeave();
    };
    doc.addEventListener("visibilitychange", state.flushVisibilityHandler);
  }

  const randomSecret = () => {
    const bytes = new Uint8Array(24);
    globalThis.crypto.getRandomValues(bytes);
    return toB64u(bytes);
  };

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

  function leaveAndContinueLater(remote) {
    if (remote && typeof remote.flushOutbox === "function") remote.flushOutbox();
    if (state.controls) state.controls.setNotice("onlineLeaveContinued");
  }

  function installRemoteControls(remote, { peerName, myColor, playerName = state.name }) {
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
      name: peerName,
      color: opposite(myColor),
      playerName,
      playerColor: myColor,
      actions: state.controls.root
    });
  }

  // One chat controller per game: a reconnect re-attaches the new channel and keeps the conversation (REVIEW §2.5).
  function startPeerChat(channels, peerName) {
    if (!state.chat) state.chat = new PeerChatController({ panel, i18n, doc });
    state.chat.start({ channel: channels.chat, peerName });
    state.chat.setPresence(opponentBar.connectionState);
  }

  function createOfflineRemote(record) {
    const { id: gameId, myColor, seatSecret } = record;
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
        const saveAndQueue = (mac) => {
          if (mac) store.setMoveMac(gameId, rev, mac);
          outbox.sendMove({ rev, from, to, mac }, {});
        };
        Promise.resolve(makeMoveMac(seatSecret, gameId, rev, from, to)).then(saveAndQueue, () => saveAndQueue(""));
      },
      flushOutbox: () => outbox.flush(),
      dispose: () => outbox.close(),
      resign() {
        session.finish("computer", "resign");
      },
      offerDraw() {},
      answerDraw() {},
      offerRematch() {},
      answerRematch() {}
    };
  }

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

  function startRematch() {
    if (state.rematchSetup) return;
    const overlay = gameEl.querySelector("#game-over");
    if (overlay) overlay.remove();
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
      if (state.controls) state.controls.setNotice("onlineResumeOffline");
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
      setup.creating = false;
      console.warn("Could not create rematch room:", error);
      if (state.controls) state.controls.setNotice("onlineResumeOffline");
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
      if (state.controls) state.controls.setNotice("onlineResumeOffline");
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

  /** Create the server room this browser waits in: seat, invite secret hash, and log all live on the room. */
  async function createHostedRoom({ ruleset, color }) {
    const context = await ensureGameContext();
    state.games = createGamesClient(context);
    const id = randomGameId();
    const inviteSecret = randomSecret();
    const seatSecret = randomSecret();
    const inviteHash = await inviteSecretHash(inviteSecret);
    await state.games.create({
      id,
      ruleset,
      mode: "live",
      inviteSecretHash: inviteHash,
      seats: {
        [color]: { name: state.name, secret: seatSecret, cert: context.identity.cert }
      }
    });
    await state.games.sync(id, {
      seat: color, secret: seatSecret, haveRev: 0, confirmSync: true,
      presence: { cert: context.identity.cert }
    });
    const saved = store.save({
      id,
      mode: "live",
      ruleset,
      myColor: color,
      myName: state.name,
      opponentName: "Opponent",
      seatSecret,
      log: [],
      macs: [],
      rev: 0,
      notation: "",
      outbox: [],
      serverRev: 0,
      status: "playing"
    }, { myTurn: color === "white" }).record;
    const remote = createOfflineRemote(saved);
    state.remote = remote;
    state.gameId = id;
    if (state.controls) state.controls.dispose();
    state.controls = new OnlineControls({
      container: center,
      i18n,
      remote,
      onCopyResume: copyResumeLink,
      onLeaveLater: () => leaveAndContinueLater(remote)
    });
    opponentBar.show({
      name: "Opponent",
      color: opposite(color),
      playerName: state.name,
      playerColor: color,
      actions: state.controls.root
    });
    setGameHash(id, { locationRef, historyRef });
    session.restore({ ruleset, humanColor: color, log: [], macs: [], opponent: remote });
    onGameStarted();
    startRendezvous(saved, color, context);
    return { id, inviteSecret };
  }

  /** Take the hosted game off the lobby and clear its waiting view (cancel, timeout, or start). */
  async function withdrawHosted() {
    const listingId = state.hostId;
    state.hostId = null;
    state.hostRoom = false;
    try {
      if (listingId && state.node) await state.node.withdraw(listingId);
    } finally {
      view.setWaiting(false);
    }
  }

  /**
   * Cancel the invite this browser waits in (REVIEW §3.2). The server deletes the room only while nobody
   * has joined and no move was played (409 otherwise, and the game stays). Then the local copy, its
   * link and its rendezvous go, and the app leaves the game.
   */
  async function cancelHosted() {
    if (!state.hostRoom) return withdrawHosted();
    const id = state.gameId;
    const record = store.get(id);
    if (record) {
      try {
        await state.games.cancel(id, { seat: record.myColor, secret: record.seatSecret });
      } catch (error) {
        if (error.status !== 404) throw error; // already gone on the server (expired): clear it here
      }
    }
    store.remove(id);
    if (state.rendezvous) state.rendezvous.stop();
    clearGameHash({ locationRef, historyRef });
    await withdrawHosted().catch(() => {});
    onGameCancelled();
  }

  /** A public listing names its room and claim secret; claiming it takes the seat on the server. */
  function claimRoomListing(listing) {
    return joinRoomInvite({ id: listing.room, secret: listing.claim });
  }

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
    if (snapshot.status === "playing" && state.hostRoom) {
      // The opponent has taken the seat: close the lobby, as a mesh game start does.
      withdrawHosted().catch(() => {});
      view.hide();
    }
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
      id: record.id,
      seat,
      secret: record.seatSecret,
      clock: { now: () => context.client.now(), after: (ms, fn) => clock.after(ms, fn) },
      getHaveRev: () => session.snapshot().rev,
      onSnapshot: applyRendezvousSnapshot,
      onStatus: (status) => {
        // The room is gone: take a still-listed public invite off the lobby so nobody claims it.
        if (status === "expired" && state.hostId) withdrawHosted().catch((error) => console.warn("Withdraw failed:", error));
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
        const peerName = peer.name || record.opponentName || "Opponent";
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
  // The local record goes when the peer confirmed, or after a grace period.
  function confirmFinishedGame(record) {
    if (!state.games || !record.seatSecret || !record.myColor) return;
    const forget = () => store.remove(record.id);
    const timer = setTimeout(forget, FINISHED_CONFIRM_GRACE_MS);
    state.games.confirm(record.id, { seat: record.myColor, secret: record.seatSecret }).then(
      (result) => {
        if (result && result.peerConfirmed) {
          clearTimeout(timer);
          forget();
        }
      },
      () => {}
    );
  }

  const api = {
    async ensureChatSession() {
      const context = await ensureGameContext();
      return context?.client?.token || null;
    },
    open({ onBack = () => {} } = {}) {
      state.onBack = onBack;
      view.show();
      refreshMyGames();
      view.setStatus({ state: "connecting" });
      const pending = locationRef && locationRef.hash && locationRef.hash.startsWith("#join=")
        ? locationRef.hash
        : readPendingInvite();
      if (pending) {
        savePendingInvite(pending);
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
            clearPendingInvite();
          } catch (error) {
            const terminal = ["taken", "closed", "forbidden", "expired", "bad-invite", "not-found"].includes(error.code)
              || ["bad-invite", "closed", "forbidden", "expired"].includes(error.message)
              || error.status === 404 || error.status === 410;
            if (terminal) {
              clearPendingInvite();
              clearInviteHash();
            }
            throw error;
          }
        } else {
          await ensureNode();
        }
      }, (error) => joining ? inviteErrorKey(error) : "onlineFailed");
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
    async resume(id, { secret = null } = {}) {
      if (session.status === "playing") {
        showResumeNotice("onlineGameInProgress");
        return { ok: false, reason: "game-in-progress" };
      }
      const record = store.get(id);
      if (record && record.status === "over") {
        clearGameHash({ locationRef, historyRef });
        return { ok: false, reason: "finished" };
      }
      if (!record && !secret) {
        clearGameHash({ locationRef, historyRef });
        showResumeNotice("onlineResumeNotFound");
        return { ok: false, reason: "not-found" };
      }
      let local = record;
      if (local && secret && secret !== local.seatSecret) {
        store.save({ ...local, seatSecret: secret });
        local = store.get(id);
      }
      // A local copy that cannot be replayed would blank the board (REVIEW §3.1).
      // Drop it and continue from the server copy, if there is one.
      if (local && !isReplayable(local)) {
        store.remove(id);
        local = null;
      }
      resetRematch();
      view.hide();
      if (state.controls) {
        state.controls.dispose();
        state.controls = null;
      }
      const renderRecord = (saved) => {
        const remote = createOfflineRemote(saved);
        state.remote = remote;
        state.gameId = saved.id;
        if (state.controls) state.controls.dispose();
        state.controls = new OnlineControls({
          container: center,
          i18n,
          remote,
          onCopyResume: copyResumeLink,
          onLeaveLater: () => leaveAndContinueLater(remote)
        });
        opponentBar.show({
          name: saved.opponentName,
          color: opposite(saved.myColor),
          playerName: saved.myName || state.name,
          playerColor: saved.myColor,
          actions: state.controls.root
        });
        setGameHash(saved.id, { locationRef, historyRef });
        session.restore({ ruleset: saved.ruleset, humanColor: saved.myColor, log: saved.log, macs: saved.macs, opponent: remote });
        onGameStarted();
      };

      // Paint the local checkpoint before any sign-in or network request.
      if (local) renderRecord(local);
      if (state.controls) state.controls.setNotice("onlineResumeSyncing");

      let server = null;
      let context = null;
      let serverSeat = local && local.myColor;
      try {
        context = await ensureGameContext();
        state.games = createGamesClient(context);
        const seatSecret = local ? local.seatSecret : secret;
        if (typeof seatSecret !== "string" || seatSecret.length < 16) throw new Error("missing-seat-secret");
        const seats = serverSeat ? [serverSeat] : ["white", "black"];
        let lastError = null;
        for (const seat of seats) {
          try {
            server = await state.games.sync(id, {
              seat,
              secret: seatSecret,
              haveRev: 0,
              presence: { cert: context.identity.cert }
            });
            serverSeat = seat;
            break;
          } catch (error) {
            lastError = error;
            if (serverSeat || error.status !== 403) throw error;
          }
        }
        if (!server && lastError) throw lastError;
        const serverSteps = server.log || server.tail || [];
        server.log = serverSteps.map((step) => Array.isArray(step) ? [step[0], step[1]] : [step.from, step.to]);
        server.macs = server.macs || serverSteps.map((step) => step.mac || "");
        if (server.rev !== server.log.length) throw new Error("incomplete-server-log");
      } catch (error) {
        if (local) {
          const status = Number(error && error.status) || 0;
          if (state.controls) {
            const notice = status === 404 ? "onlineResumeServerMissing" : "onlineResumeOffline";
            state.controls.setNotice(notice);
          }
          const transient = !status || status === 408 || status === 429 || status >= 500;
          if (context && state.games && transient && local.seatSecret.length >= 16) {
            startRendezvous(local, local.myColor, context, null, "onlineResumeOffline");
          }
          return { ok: true, id };
        }
        clearGameHash({ locationRef, historyRef });
        const notFound = Number(error && error.status) === 404;
        showResumeNotice(notFound ? "onlineResumeNotFound" : "onlineResumeUnavailable");
        return { ok: false, reason: notFound ? "not-found" : "unavailable" };
      }

      if (!local) {
        if (!serverSeat || !server || server.found === false) {
          clearGameHash({ locationRef, historyRef });
          showResumeNotice("onlineResumeNotFound");
          return { ok: false, reason: "not-found" };
        }
        if (!isReplayable({ ruleset: server.ruleset, log: server.log })) {
          clearGameHash({ locationRef, historyRef });
          showResumeNotice("onlineResumeUnavailable");
          return { ok: false, reason: "unavailable" };
        }
        local = store.save({
          id, mode: server.mode, ruleset: server.ruleset, myColor: serverSeat,
          myName: state.name, opponentName: server.peer && server.peer.name || "Opponent",
          seatSecret: secret, log: server.log, macs: server.macs, rev: server.rev,
          notation: server.notation, outbox: [], serverRev: server.rev,
          status: server.status === "over" ? "over" : "playing", result: server.result
        }).record;
      } else {
        local = store.get(id) || local;
      }

      let [action] = reconcile(local, server);
      // Never render a server log that cannot be replayed; keep the local copy instead.
      if ((action.type === "fast-forward" || action.type === "server-over") && !isReplayable({ ruleset: local.ruleset, log: action.log })) {
        action = { type: "server-behind" };
      }
      let nextRecord = local;
      let notice = "";
      if (action.type === "continue") {
        nextRecord = store.save({
          ...local, serverRev: server.rev,
          outbox: local.outbox.filter((step) => step.rev > server.rev)
        }).record;
      } else if (action.type === "fast-forward") {
        nextRecord = store.save({
          ...local, log: action.log, macs: action.macs, rev: action.log.length,
          notation: server.notation, outbox: local.outbox.filter((step) => step.rev > server.rev),
          serverRev: server.rev, status: server.status === "over" ? "over" : "playing", result: server.result
        }).record;
        notice = "onlineResumeFastForward";
      } else if (action.type === "conflict") {
        // §7 Conflict: keep both copies. Nothing is overwritten or pushed; freeze below.
        nextRecord = local;
        notice = "onlineResumeConflict";
      } else if (action.type === "push-local-tail" && context && server.status !== "over") {
        // Reconnect order (RESUMABLE_GAMES_PLAN §6.3): the tail stays in the outbox.
        // The rendezvous starts below, and the peer's hello re-sends it over P2P.
        // The server is written only if that delivery fails (MoveOutbox).
        nextRecord = local;
      } else if (action.type === "push-local-tail") {
        try {
          const fullLog = local.log.map((step, index) => ({
            from: Array.isArray(step) ? step[0] : step.from,
            to: Array.isArray(step) ? step[1] : step.to,
            mac: local.macs[index] || ""
          }));
          const accepted = await state.games.push(id, {
            seat: serverSeat, secret: local.seatSecret, baseRev: 0, steps: fullLog, replace: true,
            status: local.status, result: local.result
          });
          server.rev = accepted.rev;
          nextRecord = store.save({ ...local, serverRev: accepted.rev, outbox: local.outbox.filter((step) => step.rev > accepted.rev) }).record;
        } catch {
          notice = "onlineResumeServerBehind";
        }
      } else if (action.type === "server-behind") {
        notice = "onlineResumeServerBehind";
      } else if (action.type === "server-over") {
        nextRecord = store.save({
          ...local, log: action.log, macs: action.macs, rev: action.log.length,
          notation: server.notation, outbox: [], serverRev: server.rev,
          status: "over", result: action.result
        }).record;
        notice = "";
      } else if (action.type === "not-found") {
        clearGameHash({ locationRef, historyRef });
        showResumeNotice("onlineResumeNotFound");
        return { ok: false, reason: "not-found" };
      }

      if (context && state.games && action.type !== "conflict" && action.type !== "server-behind" && nextRecord.rev === server.rev) {
        await state.games.sync(id, {
          seat: serverSeat, secret: nextRecord.seatSecret, haveRev: nextRecord.rev,
          confirmSync: true, presence: { cert: context.identity.cert }
        });
      }

      if (nextRecord !== local || !session.status || session.snapshot().rev !== nextRecord.rev) {
        // Existing local games were already painted above; restore only when the
        // authoritative log changed, or when creating a portable-link record.
        if (!record || nextRecord.rev !== (record && record.rev) || action.type === "server-over") {
          renderRecord(nextRecord);
        }
      }
      if (action.type === "server-over" && session.status === "playing") {
        const result = action.result || {};
        session.finish(result.winnerColor == null ? null : result.winnerColor === nextRecord.myColor ? "player" : "computer", result.reason || "over");
      }
      if (action.type === "conflict") freezeOnConflict();
      if (state.controls) state.controls.setNotice(notice);
      if (context && server.status !== "over" && nextRecord.status !== "over" && action.type !== "conflict") {
        startRendezvous(nextRecord, serverSeat, context, server, notice);
      }
      return { ok: true, id };
    },
    /** Leave the lobby and release every timer and connection. */
    stop() {
      if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
      if (state.flushVisibilityHandler) doc.removeEventListener("visibilitychange", state.flushVisibilityHandler);
      if (state.pagehideHandler && win && typeof win.removeEventListener === "function") {
        win.removeEventListener("pagehide", state.pagehideHandler);
      }
      if (state.node) state.node.stop();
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
