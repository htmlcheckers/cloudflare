// Joining a room by invite or by a public listing (REVIEW §3.3).
import { randomSecret } from "./util.js";

/**
 * Builds the join helpers.
 */
export function createJoinOps({ state, session, store, view, pendingInvite, ensureGameContext, createGamesClient, createOfflineRemote, mountGame, startRendezvous, resetRematch }) {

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
    }).record;

    await state.games.sync(route.id, {
      seat, secret: seatSecret, haveRev: record.rev, confirmSync: true,
      presence: { cert: context.identity.cert }
    });

    resetRematch();
    view.hide();
    const remote = createOfflineRemote(record);
    mountGame(record, remote, { opponentName: record.opponentName, myName: record.myName });
    pendingInvite.clear();
    startRendezvous(record, seat, context, snapshot);
    return { ok: true, id: record.id };
  }

  /** A public listing names its room and claim secret; claiming it takes the seat on the server. */
  function claimRoomListing(listing) {
    return joinRoomInvite({ id: listing.room, secret: listing.claim });
  }

  return { joinRoomInvite, claimRoomListing };
}
