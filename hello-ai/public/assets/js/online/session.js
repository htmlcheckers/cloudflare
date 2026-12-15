// Session setup: the bootstrap API client, the mesh node (lobby) and the rendezvous game context.
// Both are created once and reused; the connector/ICE setup is shared by the two (REVIEW §3.3).
import { BootstrapClient } from "../net/bootstrap-client.js";
import { createSuite } from "../net/crypto-suite.js";
import { GamesClient } from "../net/games-client.js";
import { createRtcConnectors } from "../net/peer-link.js";
import { OnlineNode } from "../net/node.js";
import { clock } from "./util.js";

/**
 * @param {object} deps doc, config, state (shared with online.js), view (lobby view),
 *   nodeOptions, RTC, getTurnstileToken, trackedFetch (the connectivity-aware fetch).
 * @returns {{ ensureNode, ensureGameContext, createGamesClient }}
 */
export function createSessionOps({ doc, config, state, view, nodeOptions, RTC, getTurnstileToken, trackedFetch, locationRef }) {
  /** Bootstrap API client shared by the mesh node and the rendezvous game context (REVIEW §3.3). */
  function newBootstrapClient() {
    return new BootstrapClient({
      fetchImpl: trackedFetch,
      base: config.apiBase || "",
      wsBase: (locationRef && locationRef.origin) || "",
      getTurnstileToken,
      turnForMesh: config.turnForMesh === true
    });
  }

  /** RTC connectors for a bootstrap client: the game connector honours the hide-IP (relay-only) setting. */
  function newGameConnectors(client, settleHideIp = async () => {}) {
    return createRtcConnectors({
      // Hide my IP sends the lobby mesh and games through TURN relay only; both wait for the TURN decision first.
      getIceServers: async (kind) => {
        await settleHideIp();
        return client.iceServers(kind === "game" || state.hideIp ? "game" : "mesh");
      },
      getIceTransportPolicy: () => state.hideIp ? "relay" : "all",
      onConnectionInfo: (info) => {
        state.lastConnection = info;
        console.info("Online ICE connection", info);
      },
      RTCPeerConnectionCtor: RTC
    });
  }

  async function ensureNode() {
    if (state.node && ["connecting", "seed", "online"].includes(state.node.state)) return state.node;
    if (state.nodeStarting) return state.nodeStarting;
    state.nodeStarting = (async () => {
    const client = newBootstrapClient();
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
    // The first connector call runs after the session token exists, so TURN is known before any link is made.
    let hideIpDecision = null;
    const settleHideIp = () => {
      if (!hideIpDecision) {
        hideIpDecision = client.iceServers("game").then((servers) => {
          state.turnAvailable = servers.some((server) => {
            const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
            return urls.some((url) => typeof url === "string" && (url.startsWith("turn:") || url.startsWith("turns:")));
          });
          state.hideIp = state.turnAvailable;
          view.setHideIpAvailable(state.turnAvailable);
          view.setHideIp(state.hideIp);
        });
      }
      return hideIpDecision;
    };
    const connectors = newGameConnectors(client, settleHideIp);
    const node = new OnlineNode({
      suite,
      api: client,
      connectors,
      clock,
      name: state.name,
      wsEnabled: config.ws === true,
      visible: () => doc.visibilityState !== "hidden",
      onStatus: (status) => view.setStatus(status),
      ...nodeOptions
    });
    if (state.visibilityHandler) doc.removeEventListener("visibilitychange", state.visibilityHandler);
    state.visibilityHandler = () => node.setVisible(doc.visibilityState !== "hidden");
    doc.addEventListener("visibilitychange", state.visibilityHandler);
    state.node = node;
    await node.start();
    state.gameContext = { client, suite, identity: node.identity, connector: connectors.game, wsEnabled: config.ws === true };
    await settleHideIp();
    return node;
    })();
    try {
      return await state.nodeStarting;
    } finally {
      state.nodeStarting = null;
    }
  }

  async function ensureGameContext() {
    if (state.contextPromise) return state.contextPromise;
    state.contextPromise = (async () => {
    if (state.gameContext && state.gameContext.identity.cert) {
      if (await state.gameContext.suite.verifyCert(state.gameContext.identity.cert)) return state.gameContext;
      await refreshRendezvousSession(state.gameContext);
      return state.gameContext;
    }
    const client = newBootstrapClient();
    const { pub } = await client.keys();
    const suite = createSuite({ serverPublicJwk: pub, now: () => client.now() });
    const identity = await suite.generateIdentity();
    const sessionData = await client.session({ sp: identity.sp, ap: identity.ap });
    identity.cert = sessionData.cert;
    const certified = await suite.verifyCert(identity.cert);
    if (!certified) throw new Error("Invalid rendezvous certificate from the server");
    identity.id = certified.id;
    const connectors = newGameConnectors(client);
    state.client = client;
    state.gameContext = { client, suite, identity, connector: connectors.game, wsEnabled: config.ws === true };
    state.games = createGamesClient(state.gameContext);
    return state.gameContext;
    })();
    try {
      return await state.contextPromise;
    } finally {
      state.contextPromise = null;
    }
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

  return { ensureNode, ensureGameContext, createGamesClient };
}
