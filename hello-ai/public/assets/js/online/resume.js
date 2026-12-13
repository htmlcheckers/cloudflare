// Resume: restore a stored game from the local copy and the server copy, then reconnect (REVIEW §3.3).
import { isReplayable, reconcile } from "../app/resume.js";
import { clearGameHash } from "../services/game-url.js";

/**
 * Builds the resume entry point, used by the lobby and by the game-hash resume handler.
 */
export function createResumeOps({ state, session, store, view, locationRef, historyRef, ensureGameContext, createGamesClient, createOfflineRemote, mountGame, startRendezvous, freezeOnConflict, resetRematch }) {
  function showResumeNotice(key) {
    if (!view.visible) view.show();
    view.setNotice(key);
  }

  async function resume(id, { secret = null } = {}) {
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
      mountGame(saved, remote, { opponentName: saved.opponentName, myName: saved.myName || state.name });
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
    // A draw offer persisted on the server: the opponent gets the question, the offerer sees it was sent.
    let drawNotice = "";
    if (server && server.drawOffer && server.status !== "over" && action.type !== "conflict") {
      if (server.drawOffer.by === serverSeat) drawNotice = "onlineDrawSent";
      else drawNotice = "drawOffered";
    }
    if (drawNotice === "onlineDrawSent" && state.controls) state.controls.setNotice(drawNotice);
    if (drawNotice === "drawOffered" && state.controls) state.controls.handle({ type: "draw-offer" });
    if (context && server.status !== "over" && nextRecord.status !== "over" && action.type !== "conflict") {
      startRendezvous(nextRecord, serverSeat, context, server, drawNotice || notice);
    }
    return { ok: true, id };
  }

  return { resume };
}
