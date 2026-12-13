// Hosting: create the room this browser waits in, take it off the lobby, and cancel it (REVIEW §3.3).
import { inviteSecretHash } from "../net/games-client.js";
import { clearGameHash } from "../services/game-url.js";
import { randomGameId, randomSecret } from "./util.js";

/** The seat is taken, cancelled, or gone: the invite leaves the game header. The server index follows the room. */
export async function withdrawHosted({ state }) {
  state.hostRoom = false;
  if (state.controls) state.controls.hideInvite();
}


/**
 * Builds the hosting helpers.
 */
export function createHostingOps({ state, store, locationRef, historyRef, ensureGameContext, createGamesClient, createOfflineRemote, mountGame, startRendezvous, onGameCancelled }) {

  /** Create the server room this browser waits in: seat, invite secret hash, and log all live on the room. */
  async function createHostedRoom({ ruleset, color, listed = false }) {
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
      inviteSecret,
      listed,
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
      seatOpen: true,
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
    mountGame({ id, ruleset, myColor: color, log: [], macs: [] }, remote, { opponentName: "Opponent", myName: state.name, seatOpen: true });
    startRendezvous(saved, color, context);
    return { id, inviteSecret };
  }

  /**
   * Cancel the invite this browser waits in (REVIEW §3.2). The server deletes the room only while nobody
   * has joined and no move was played (409 otherwise, and the game stays). Then the local copy, its
   * link and its rendezvous go, and the app leaves the game.
   */
  async function cancelHosted() {
    if (!state.hostRoom) return withdrawHosted({ state });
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
    await withdrawHosted({ state }).catch(() => {});
    onGameCancelled();
  }

  return { createHostedRoom, cancelHosted };
}
