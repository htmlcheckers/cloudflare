// Hosting: create the room this browser waits in, take it off the lobby, and cancel it (REVIEW §3.3).
import { inviteSecretHash } from "../net/games-client.js";
import { clearGameHash } from "../services/game-url.js";
import { randomGameId, randomSecret } from "./util.js";

/** Take the hosted game off the lobby and clear its waiting view (cancel, timeout, or start). */
export async function withdrawHosted({ state, view }) {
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
 * Builds the hosting helpers.
 */
export function createHostingOps({ state, store, view, locationRef, historyRef, ensureGameContext, createGamesClient, createOfflineRemote, mountGame, startRendezvous, onGameCancelled }) {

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
    mountGame({ id, ruleset, myColor: color, log: [], macs: [] }, remote, { opponentName: "Opponent", myName: state.name });
    startRendezvous(saved, color, context);
    return { id, inviteSecret };
  }

  /**
   * Cancel the invite this browser waits in (REVIEW §3.2). The server deletes the room only while nobody
   * has joined and no move was played (409 otherwise, and the game stays). Then the local copy, its
   * link and its rendezvous go, and the app leaves the game.
   */
  async function cancelHosted() {
    if (!state.hostRoom) return withdrawHosted({ state, view });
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
    await withdrawHosted({ state, view }).catch(() => {});
    onGameCancelled();
  }

  return { createHostedRoom, cancelHosted };
}
