import { GameState } from "../public/assets/js/core/game-state.js";
import { applyStep, evaluateOutcome, MAX_GAME_STEPS, replay, stepLimitOutcome } from "../public/assets/js/core/replay.js";
import { RulesEngine } from "../public/assets/js/core/rules-engine.js";
import { isRuleset } from "../public/assets/js/core/rulesets.js";
import { fromB64u, sha256Bytes, toB64u } from "../public/assets/js/net/crypto-suite.js";
import { sanitizeName } from "../public/assets/js/net/protocol.js";
import { readToken } from "./session-auth.js";

const encoder = new TextEncoder();

export const MAX_LOG_STEPS = MAX_GAME_STEPS;
export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_MAILBOX = 20;
export const MAILBOX_TTL_MS = 2 * 60 * 1000;
const HEARTBEAT_WRITE_MS = 15 * 1000;
const UNAUTHENTICATED_SOCKET_TTL_MS = 45 * 1000;
export const ACTIVE_RETENTION_MS = 14 * 24 * 3600 * 1000;
export const OVER_RETENTION_MS = 7 * 24 * 3600 * 1000;
export const CONFIRMED_RETENTION_MS = 24 * 3600 * 1000;
export const DEFAULT_ASYNC_MOVE_TIMEOUT_MS = 3 * 24 * 3600 * 1000;
export const DEFAULT_LIVE_ABANDON_MS = 24 * 3600 * 1000;
// Open invites live in one index object (fixed id, never a valid room id) so the lobby can list them.
export const OPEN_INDEX_ID = "open index";
const OPEN_LIST_LIMIT = 100;
const openKey = (createdAt, id) => `open:${String(Math.trunc(createdAt)).padStart(16, "0")}:${id}`;

const opposite = (color) => (color === "white" ? "black" : "white");
// Sent to sockets when the room changed over REST: the client answers with a sync (WEBSOCKET_SIGNALING_PROPOSAL §6).
const CHANGED = { t: "changed" };
const isSafeId = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v);
const isSecret = (v) => typeof v === "string" && v.length >= 16 && v.length <= 256;

function equalStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hashSecret(secret) {
  return toB64u(await sha256Bytes(secret));
}

export async function verifyStepMac(secret, gameId, rev, from, to, mac) {
  if (!isSecret(secret) || typeof mac !== "string" || !mac) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "HMAC",
      key,
      fromB64u(mac),
      encoder.encode(`${gameId}|${rev}|${from}|${to}`)
    );
  } catch {
    return false;
  }
}

function publicSeat(seat) {
  if (!seat) return null;
  return {
    name: seat.name,
    lastSeenAt: seat.lastSeenAt || 0,
    cert: seat.cert || ""
  };
}

function sanitizeRoomForSeat(room, mySeat) {
  const peerColor = opposite(mySeat);
  return {
    id: room.id,
    mode: room.mode,
    ruleset: room.ruleset,
    status: room.status,
    rev: room.rev,
    notation: room.notation,
    turn: room.turn,
    log: room.log,
    macs: room.macs,
    result: room.result,
    drawOffer: room.drawOffer || null,
    moveTimeoutMs: room.moveTimeoutMs,
    abandonAfterMs: room.abandonAfterMs,
    lastMoveAt: room.lastMoveAt,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    seat: mySeat,
    me: publicSeat(room.seats[mySeat]),
    peer: publicSeat(room.seats[peerColor])
  };
}

/**
 * SQLite-backed Durable Object for a single resumable/async online game.
 * Stores moves, seat secrets/hashes, presence, encrypted signal mailbox, and
 * schedules an alarm for automatic expiry cleanup.
 */
export class GameRoom {
  constructor(state, env = {}) {
    this.state = state;
    this.storage = state.storage;
    this.env = env;
    this.activeRetentionMs = Number(env?.GAME_RETENTION_MS) || ACTIVE_RETENTION_MS;
    this.overRetentionMs = Number(env?.GAME_OVER_RETENTION_MS) || OVER_RETENTION_MS;
  }

  async #load() {
    return (await this.storage.get("game")) || null;
  }

  /** When the room expires. Once a seat confirmed a finished game, the 24 h fallback applies. */
  #expiresAt(room) {
    if (room.status === "over" && room.confirmedAt) return room.confirmedAt + CONFIRMED_RETENTION_MS;
    // An open invite (no joiner, no move) never expires: it stays joinable until it is taken or cancelled.
    if (room.status === "waiting" && room.log.length === 0) return Infinity;
    const ttl = room.status === "over" ? this.overRetentionMs : this.activeRetentionMs;
    return room.updatedAt + ttl;
  }

  async #destroy() {
    await this.storage.deleteAll();
    // deleteAll() keeps the alarm unless the compat flag delete_all_deletes_alarm is set.
    if (typeof this.storage.deleteAlarm === "function") {
      await this.storage.deleteAlarm();
    }
  }

  async #save(room, now) {
    room.updatedAt = now;
    const raw = JSON.stringify(room);
    if (raw.length > MAX_RECORD_BYTES) {
      return { ok: false, status: 413, error: "record-too-large" };
    }
    await this.storage.put("game", room);
    await this.#setAlarm(this.#expiresAt(room));
    return { ok: true };
  }

  /** Arms the alarm for a finite time; an infinite expiry clears it (socket deadlines re-arm it in alarm()). */
  async #setAlarm(at) {
    if (Number.isFinite(at)) {
      if (typeof this.storage.setAlarm === "function") await this.storage.setAlarm(at);
    } else if (typeof this.storage.deleteAlarm === "function") {
      await this.storage.deleteAlarm();
    }
  }

  /** Talks to the open-invite index object; a create fails (and can be retried) if this throws. */
  async #indexCall(op, payload) {
    const games = this.env?.GAMES;
    if (!games) throw new Error("index-unavailable");
    const res = await games.get(games.idFromName(OPEN_INDEX_ID)).fetch(
      new Request(`https://games/${op}`, { method: "POST", body: JSON.stringify(payload) })
    );
    if (!res.ok) throw new Error("index-failed");
  }

  /** Removes an open invite from the index once it is taken or cancelled. Best effort: a stale entry only answers 409 on join. */
  async #unlist(room) {
    try {
      await this.#indexCall("open-delete", { createdAt: room.createdAt, id: room.id });
    } catch (error) {
      console.log("open index", error && error.message);
    }
  }

  async #openList() {
    const entries = await this.storage.list({ prefix: "open:", reverse: true, limit: OPEN_LIST_LIMIT });
    return [...entries.values()];
  }

  #openIndexSockets() {
    if (typeof this.state.getWebSockets !== "function") return [];
    return this.state.getWebSockets().flatMap((ws) => {
      const attachment = ws.deserializeAttachment();
      return attachment?.openIndex && attachment.authenticated ? [{ ws, attachment }] : [];
    });
  }

  async #broadcastOpenIndex() {
    const listings = await this.#openList();
    for (const { ws } of this.#openIndexSockets()) this.#sendSocket(ws, { t: "snapshot", listings });
  }

  /** Index object only: stores, deletes or lists open-invite entries (newest first). */
  async #openIndex(op, request) {
    if (op === "open-list") {
      return Response.json(await this.#openList());
    }
    const body = await request.json();
    const key = openKey(body.createdAt, body.id);
    if (op === "open-put") await this.storage.put(key, body.entry);
    else await this.storage.delete(key);
    await this.#broadcastOpenIndex();
    return Response.json({ ok: true });
  }

  async #openIndexMessage(ws, message, attachment) {
    let data;
    try { data = JSON.parse(message); } catch { return ws.close(1003, "invalid JSON"); }
    if (!attachment.authenticated) {
      if (data.t !== "hello" || data.v !== 1 || typeof data.token !== "string" || data.token.length > 512) {
        return ws.close(1008, "hello required");
      }
      const request = new Request("https://open-index.invalid", { headers: { Authorization: `Bearer ${data.token}` } });
      const session = await readToken(this.env, request);
      if (!session) return ws.close(1008, "unauthorized");
      attachment = { openIndex: true, authenticated: true, peerId: session.id, seenAt: Date.now() };
      ws.serializeAttachment(attachment);
      this.#sendSocket(ws, { t: "snapshot", listings: await this.#openList() });
      const hasUnauthenticated = this.state.getWebSockets().some((peer) => !peer.deserializeAttachment()?.authenticated);
      if (!hasUnauthenticated && typeof this.storage.deleteAlarm === "function") await this.storage.deleteAlarm();
      return;
    }
    if (data.t === "bye") return ws.close(1000, "bye");
    return ws.close(1008, "unsupported message");
  }

  async #authenticate(room, seatColor, secret) {
    if (seatColor !== "white" && seatColor !== "black") return false;
    if (!isSecret(secret)) return false;
    const seat = room.seats && room.seats[seatColor];
    if (!seat) return false;
    if (seat.secret) return equalStrings(seat.secret, secret);
    if (seat.secretHash) {
      const actualHash = await hashSecret(secret);
      if (equalStrings(actualHash, seat.secretHash)) {
        seat.secret = secret;
        return true;
      }
    }
    return false;
  }

  #pruneMailbox(room, now) {
    if (!Array.isArray(room.mailbox)) room.mailbox = [];
    room.mailbox = room.mailbox.filter((item) => item && now - item.at <= MAILBOX_TTL_MS);
    if (room.mailbox.length > MAX_MAILBOX) {
      room.mailbox.splice(0, room.mailbox.length - MAX_MAILBOX);
    }
  }

  async alarm() {
    const room = await this.#load();
    const now = Date.now();
    const expiresAt = room ? this.#expiresAt(room) : Infinity;
    let nextAlarm = expiresAt;
    for (const ws of (this.state.getWebSockets?.() || [])) {
      const attachment = ws.deserializeAttachment() || {};
      if (attachment.authenticated) continue;
      const deadline = (attachment.seenAt || now) + UNAUTHENTICATED_SOCKET_TTL_MS;
      if (deadline <= now) {
        try { ws.close(1001, "hello timeout"); } catch {}
      } else {
        nextAlarm = Math.min(nextAlarm, deadline);
      }
    }
    if (!room || now < expiresAt) {
      await this.#setAlarm(nextAlarm);
      return;
    }
    await this.#destroy();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const op = url.pathname.slice(1);
    if ((op === "ws" || op === "open-ws") && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ authenticated: false, openIndex: op === "open-ws", seenAt: Date.now() });
      const room = await this.#load();
      const deadline = Date.now() + UNAUTHENTICATED_SOCKET_TTL_MS;
      const currentAlarm = await this.storage.getAlarm?.();
      const nextAlarm = Math.min(currentAlarm ?? Infinity, room ? this.#expiresAt(room) : deadline, deadline);
      if (Number.isFinite(nextAlarm) && typeof this.storage.setAlarm === "function") {
        await this.storage.setAlarm(nextAlarm);
      }
      return new Response(null, { status: 101, webSocket: client });
    }
    if (op === "open-list" || op === "open-put" || op === "open-delete") return this.#openIndex(op, request);
    const body = await request.json();
    const now = Number.isFinite(body._now) ? body._now : Date.now();

    if (op === "create") return this.#create(body, now);

    const room = await this.#load();
    if (!room) return Response.json({ error: "not-found" }, { status: 404 });

    if (op === "join") return this.#notified(await this.#join(room, body, now), () => this.#broadcastAll(CHANGED));

    const hadSecret = Boolean(room.seats?.[body.seat]?.secret);
    const authed = await this.#authenticate(room, body.seat, body.secret);
    if (!authed) return Response.json({ error: "forbidden" }, { status: 403 });
    if (!hadSecret && room.seats?.[body.seat]?.secret) await this.#save(room, now);

    if (op === "push") return this.#notified(await this.#push(room, body, now), () => this.#broadcastSeat(opposite(body.seat), CHANGED));
    if (op === "sync") return this.#sync(room, body, now);
    if (op === "signal") return this.#notified(await this.#signal(room, body, now), () => this.#broadcastSeat(opposite(body.seat), CHANGED));
    if (op === "event") return this.#notified(await this.#event(room, body, now), () => this.#broadcastSeat(opposite(body.seat), CHANGED));
    if (op === "confirm") return this.#confirm(room, body, now);
    if (op === "cancel") return this.#notified(await this.#cancel(room), () => this.#broadcastAll(CHANGED));
    if (op === "summary") return this.#summary(room, body);
    return Response.json({ error: "not-found" }, { status: 404 });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 20000) return ws.close(1009, "message too large");
    const attachment = ws.deserializeAttachment() || { authenticated: false };
    if (attachment.openIndex) return this.#openIndexMessage(ws, message, attachment);
    let data;
    try { data = JSON.parse(message); } catch { return ws.close(1003, "invalid JSON"); }
    const now = Date.now();
    let roomAttachment = attachment;
    let room = await this.#load();
    if (!room) return ws.close(4404, "game not found");

    if (!roomAttachment.authenticated) {
      if (data.t !== "hello" || !["white", "black"].includes(data.seat) || typeof data.secret !== "string" || data.secret.length > 256 ||
          typeof data.cert !== "string" || data.cert.length > 1200 || !Number.isInteger(data.haveRev) || data.haveRev < 0 ||
          !Number.isInteger(data.signalSince) || data.signalSince < 0) return ws.close(1008, "invalid hello");
      const hadSecret = Boolean(room.seats?.[data.seat]?.secret);
      if (!await this.#authenticate(room, data.seat, data.secret)) return ws.close(1008, "unauthorized");
      if (!hadSecret && room.seats?.[data.seat]?.secret) await this.#save(room, now);
      roomAttachment = { authenticated: true, id: room.id, seat: data.seat, secret: data.secret, signalSince: data.signalSince, messages: 0, windowAt: now };
      ws.serializeAttachment(roomAttachment);
      const sync = await this.#sync(room, {
        seat: data.seat, secret: data.secret, haveRev: data.haveRev,
        signalSince: data.signalSince, presence: { cert: data.cert }
      }, now);
      const snapshot = await sync.json();
      if (sync.status !== 200) return ws.close(1008, "sync rejected");
      this.#sendSocket(ws, { t: "state", snapshot });
      room = await this.#load();
      this.#broadcastPeer(room, data.seat, true);
      return;
    }

    if (roomAttachment.id !== room.id || !await this.#authenticate(room, roomAttachment.seat, roomAttachment.secret)) return ws.close(1008, "unauthorized");
    if (now - roomAttachment.windowAt >= 1000) { roomAttachment.windowAt = now; roomAttachment.messages = 0; }
    roomAttachment.messages++;
    if (roomAttachment.messages > 40) return ws.close(1008, "rate limited");

    if (data.t === "bye") return ws.close(1000, "bye");
    if (data.t === "sig" && typeof data.enc === "string" && data.enc.length <= 16384) {
      const response = await this.#signal(room, { seat: roomAttachment.seat, enc: data.enc }, now);
      if (response.status !== 200) return ws.close(1008, "signal rejected");
      const n = (await response.json()).n;
      const target = opposite(roomAttachment.seat);
      this.#broadcastSeat(target, { t: "sig", n, enc: data.enc });
      roomAttachment.signalSince = Math.max(roomAttachment.signalSince, n);
      ws.serializeAttachment(roomAttachment);
      return;
    }
    if (data.t === "push" && Number.isInteger(data.baseRev) && Array.isArray(data.steps)) {
      const response = await this.#push(room, {
        seat: roomAttachment.seat, secret: roomAttachment.secret, baseRev: data.baseRev,
        steps: data.steps, replace: data.replace === true, status: data.status, result: data.result
      }, now);
      const result = await response.json();
      if (response.status !== 200) return this.#sendSocket(ws, { t: "error", error: result });
      this.#broadcastSeat(opposite(roomAttachment.seat), { t: "tail", rev: result.rev, status: result.status });
      return this.#sendSocket(ws, { t: "pushed", ...result });
    }
    if (data.t === "event" && ["resign", "draw", "claim-abandon"].includes(data.type)) {
      const response = await this.#event(room, { seat: roomAttachment.seat, type: data.type, action: data.action }, now);
      const result = await response.json();
      this.#sendSocket(ws, { t: "event-result", ...result });
      if (result.status === "over") this.#broadcastAll({ t: "over", result: result.result });
      else if (response.status === 200) this.#broadcastSeat(opposite(roomAttachment.seat), CHANGED);
    }
  }

  webSocketClose(ws, code, reason) {
    const attachment = ws.deserializeAttachment();
    if (attachment && attachment.authenticated && !attachment.openIndex) {
      this.#load().then((room) => room && this.#broadcastPeer(room, attachment.seat, false)).catch(() => {});
    }
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
    else ws.close();
  }

  webSocketError(ws) { ws.close(1011, "socket error"); }

  #roomSockets() {
    return this.state.getWebSockets().flatMap((ws) => {
      const attachment = ws.deserializeAttachment();
      return attachment?.authenticated && !attachment.openIndex ? [{ ws, attachment }] : [];
    });
  }

  #sendSocket(ws, data) { try { ws.send(JSON.stringify(data)); } catch {} }
  #broadcastSeat(seat, data) { for (const { ws, attachment } of this.#roomSockets()) if (attachment.seat === seat) this.#sendSocket(ws, data); }
  #broadcastAll(data) { for (const { ws } of this.#roomSockets()) this.#sendSocket(ws, data); }

  /** Passes a successful REST write on to the room's sockets; errors are returned unchanged. */
  #notified(response, notify) {
    if (response.status === 200) notify();
    return response;
  }

  #broadcastPeer(room, seat, present) {
    const peer = opposite(seat);
    const active = this.#roomSockets().some(({ attachment }) => attachment.seat === seat);
    const info = publicSeat(room.seats[seat]);
    this.#broadcastSeat(peer, { t: "peer", present: present && active, cert: info?.cert || "", lastSeenAt: info?.lastSeenAt || Date.now() });
  }

  async #create(body, now) {
    const existing = await this.#load();
    if (existing) {
      // Idempotent if a creator retries with matching credentials.
      for (const color of ["white", "black"]) {
        const offered = body.seats && body.seats[color];
        if (offered && offered.secret && (await this.#authenticate(existing, color, offered.secret))) {
          return Response.json({ id: existing.id });
        }
      }
      return Response.json({ error: "exists" }, { status: 409 });
    }

    if (!isSafeId(body.id) || !isRuleset(body.ruleset)) {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }
    const mode = body.mode === "live" ? "live" : "async";
    const seatsInput = body.seats && typeof body.seats === "object" ? body.seats : null;
    if (!seatsInput) return Response.json({ error: "bad-request" }, { status: 400 });

    const normalizeSeat = (s) => {
      if (!s || typeof s !== "object") return null;
      const secret = isSecret(s.secret) ? s.secret : "";
      const secretHash = typeof s.secretHash === "string" && s.secretHash.length >= 16 ? s.secretHash : "";
      if (!secret && !secretHash) return null;
      return {
        name: sanitizeName(s.name, "Player"),
        secret,
        secretHash: secretHash || "",
        lastSeenAt: secret ? now : 0,
        cert: typeof s.cert === "string" ? s.cert.slice(0, 1200) : ""
      };
    };

    const white = normalizeSeat(seatsInput.white);
    const black = normalizeSeat(seatsInput.black);
    const isInvite = (white && !black) || (black && !white);
    const isMatch = Boolean(white && black && (white.secret || black.secret));

    if (!isMatch && !(isInvite && typeof body.inviteSecretHash === "string" && body.inviteSecretHash.length >= 16)) {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }

    const moveTimeoutMs =
      body.moveTimeoutMs === 0 || body.moveTimeoutMs === null
        ? 0
        : Number.isFinite(body.moveTimeoutMs) && body.moveTimeoutMs > 0
          ? Math.min(Number(body.moveTimeoutMs), 30 * 24 * 3600 * 1000)
          : DEFAULT_ASYNC_MOVE_TIMEOUT_MS;
    const abandonAfterMs =
      Number.isFinite(body.abandonAfterMs) && body.abandonAfterMs > 0
        ? Math.min(Number(body.abandonAfterMs), 30 * 24 * 3600 * 1000)
        : DEFAULT_LIVE_ABANDON_MS;

    // Only a public invite whose claim matches its hash is listed; the claim is what a joiner presents.
    const listed =
      isInvite && body.listed === true && isSecret(body.inviteSecret) &&
      equalStrings(await hashSecret(body.inviteSecret), body.inviteSecretHash);
    const initial = GameState.initial(body.ruleset);
    const room = {
      v: 1,
      id: body.id,
      mode,
      ruleset: body.ruleset,
      status: isInvite ? "waiting" : "playing",
      seats: { white, black },
      invite: isInvite ? { secretHash: body.inviteSecretHash } : null,
      rev: 0,
      notation: initial.toNotation(),
      turn: "white",
      log: [],
      macs: [],
      result: null,
      drawOffer: null,
      moveTimeoutMs,
      abandonAfterMs,
      lastMoveAt: 0,
      signalSeq: 0,
      mailbox: [],
      createdAt: now,
      updatedAt: now
    };

    if (listed) {
      const seat = room.seats.white || room.seats.black;
      const entry = {
        id: room.id,
        name: seat.name,
        ruleset: room.ruleset,
        color: room.seats.white ? "white" : "black",
        claim: body.inviteSecret,
        createdAt: now
      };
      await this.#indexCall("open-put", { createdAt: now, id: room.id, entry });
    }
    const saved = await this.#save(room, now);
    if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
    return Response.json({ id: room.id });
  }

  async #join(room, body, now) {
    if (room.status !== "waiting" || !room.invite) {
      return Response.json({ error: "taken" }, { status: 409 });
    }
    if (typeof body.inviteSecret !== "string" || !body.inviteSecret) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const providedHash = await hashSecret(body.inviteSecret);
    if (!equalStrings(providedHash, room.invite.secretHash)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    if (!isSecret(body.seatSecret)) {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }
    const openSeat = !room.seats.white ? "white" : !room.seats.black ? "black" : null;
    if (!openSeat) return Response.json({ error: "taken" }, { status: 409 });

    room.seats[openSeat] = {
      name: sanitizeName(body.name, "Player"),
      secret: body.seatSecret,
      secretHash: "",
      lastSeenAt: now,
      cert: typeof body.cert === "string" ? body.cert.slice(0, 1200) : ""
    };
    room.invite = null;
    room.status = "playing";
    room.lastMoveAt = now;

    const saved = await this.#save(room, now);
    if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
    await this.#unlist(room);
    return Response.json({ seat: openSeat, game: sanitizeRoomForSeat(room, openSeat) });
  }

  async #push(room, body, now) {
    if (!Number.isInteger(body.baseRev) || body.baseRev < 0 || !Array.isArray(body.steps) || body.steps.length > MAX_LOG_STEPS) {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }

    const { steps } = body;
    const storedLog = Array.isArray(room.log) ? room.log : [];
    const coords = (step) => Array.isArray(step) ? step : [step?.from, step?.to];
    const prefix = (a, b) => a.length <= b.length && a.every((step, index) => {
      const [from, to] = coords(step);
      const [otherFrom, otherTo] = coords(b[index]);
      return from === otherFrom && to === otherTo;
    });
    if (storedLog.length && !prefix(storedLog, steps)) {
      const error = prefix(steps, storedLog) ? "ahead" : "conflict";
      return Response.json({ error, rev: room.rev || storedLog.length, tail: [] }, { status: 409 });
    }
    if (room.status === "over" && steps.length > storedLog.length) {
      return Response.json({ error: "already-over" }, { status: 422 });
    }

    const engine = new RulesEngine(room.ruleset);
    const { state } = replay(room.ruleset, []);
    const addedLog = [];
    const addedMacs = [];
    let outcome = null;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || !Number.isInteger(step.from) || !Number.isInteger(step.to)) {
        return Response.json({ rejectedAt: i, error: "bad-step" }, { status: 422 });
      }
      if (outcome) {
        return Response.json({ rejectedAt: i, error: "already-over" }, { status: 422 });
      }
      const applied = applyStep(engine, state, { from: step.from, to: step.to });
      if (!applied.valid) {
        return Response.json({ rejectedAt: i, error: applied.error || "illegal-move" }, { status: 422 });
      }
      // Stored history is immutable. Authenticate every newly appended step with
      // the secret belonging to the color that actually made that move.
      const mac = typeof step.mac === "string" ? step.mac : "";
      if (i >= storedLog.length) {
        const mover = room.seats?.[applied.color];
        if (!mover) return Response.json({ rejectedAt: i, error: "unseated-move" }, { status: 422 });
        if (!mover.secret) return Response.json({ rejectedAt: i, error: "unverified-mac" }, { status: 422 });
        if (!await verifyStepMac(mover.secret, room.id, state.revision, step.from, step.to, mac)) {
          return Response.json({ rejectedAt: i, error: "bad-mac" }, { status: 422 });
        }
      }
      addedLog.push([step.from, step.to]);
      addedMacs.push(i < storedLog.length ? (room.macs?.[i] || "") : mac);
      if (!applied.keepTurn) {
        outcome = evaluateOutcome(engine, state);
      }
      if (!outcome) outcome = stepLimitOutcome(addedLog.length);
    }

    room.log = addedLog;
    room.macs = addedMacs;
    room.rev = state.revision;
    room.notation = state.toNotation();
    room.turn = state.turn;
    room.lastMoveAt = now;
    room.drawOffer = null;
    room.synced = { [body.seat]: room.rev };
    room.seats[body.seat].lastSeenAt = now;
    // A host pushing into an open invite keeps the room waiting, so a joiner can still take the seat.
    room.status = outcome || room.status === "over"
      ? "over"
      : room.status === "waiting" ? "waiting" : "playing";
    room.result = outcome || (room.status === "over" ? room.result : null);

    const saved = await this.#save(room, now);
    if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
    return Response.json({
      rev: room.rev,
      notation: room.notation,
      status: room.status,
      result: room.result
    });
  }

  async #sync(room, body, now) {
    const haveRev = Number.isInteger(body.haveRev) && body.haveRev >= 0 ? body.haveRev : 0;
    const hasSnapshot = Number.isInteger(room.rev);
    const currentRev = Number.isInteger(room.rev) ? room.rev : 0;
    const signalSince = Number.isInteger(body.signalSince) && body.signalSince >= 0 ? body.signalSince : 0;
    const seat = room.seats[body.seat];
    const previousSeen = seat.lastSeenAt;
    const previousCert = seat.cert;
    seat.lastSeenAt = now;
    if (body.presence && typeof body.presence.cert === "string") {
      seat.cert = body.presence.cert.slice(0, 1200);
    }

    const mailboxSize = Array.isArray(room.mailbox) ? room.mailbox.length : 0;
    this.#pruneMailbox(room, now);
    const mailboxChanged = room.mailbox.length !== mailboxSize;
    const confirmedSync = body.confirmSync === true && hasSnapshot && haveRev === currentRev;
    room.synced = room.synced || {};
    if (confirmedSync) room.synced[body.seat] = haveRev;
    const bothSynced = confirmedSync && room.synced[opposite(body.seat)] === currentRev;

    const tail =
      haveRev < currentRev
        ? room.log.slice(haveRev).map(([from, to], idx) => ({
            rev: haveRev + idx + 1,
            from,
            to,
            mac: room.macs[haveRev + idx] || ""
          }))
        : [];
    const signals = room.mailbox.filter((item) => item.to === body.seat && item.n > signalSince);
    const peerColor = opposite(body.seat);

    const response = {
      id: room.id,
      found: hasSnapshot,
      mode: room.mode,
      ruleset: room.ruleset,
      rev: currentRev,
      log: room.log,
      macs: room.macs,
      notation: room.notation,
      turn: room.turn,
      status: room.status,
      result: room.result,
      drawOffer: room.drawOffer || null,
      tail,
      lastMoveAt: room.lastMoveAt,
      createdAt: room.createdAt,
      moveTimeoutMs: room.moveTimeoutMs,
      abandonAfterMs: room.abandonAfterMs,
      peer: publicSeat(room.seats[peerColor]),
      signals,
      now,
      deleted: bothSynced
    };

    if (bothSynced) {
      // Both devices acknowledged this exact snapshot. Keep the room metadata and
      // seat credentials, but discard the server's copy of the game log.
      const initial = GameState.initial(room.ruleset);
      room.rev = null;
      room.log = [];
      room.macs = [];
      room.notation = initial.toNotation();
      room.drawOffer = null;
      room.synced = {};
    }
    // A plain poll that only refreshes lastSeenAt does not need a full write: the
    // stored copy is at most HEARTBEAT_WRITE_MS old, and the expiry alarm is
    // re-armed by the next real write, so the room lives on the same schedule.
    const heartbeatOnly =
      !confirmedSync &&
      !bothSynced &&
      !mailboxChanged &&
      seat.cert === previousCert &&
      Number.isFinite(previousSeen) &&
      now >= previousSeen &&
      now - previousSeen < HEARTBEAT_WRITE_MS;
    if (heartbeatOnly) return Response.json(response);

    const saved = await this.#save(room, now);
    if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
    return Response.json(response);
  }

  async #signal(room, body, now) {
    if (typeof body.enc !== "string" || !body.enc || body.enc.length > 16384) {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }
    const to = opposite(body.seat);
    room.seats[body.seat].lastSeenAt = now;
    this.#pruneMailbox(room, now);
    room.signalSeq = (room.signalSeq || 0) + 1;
    const n = room.signalSeq;
    room.mailbox.push({ n, to, enc: body.enc, at: now });
    if (room.mailbox.length > MAX_MAILBOX) {
      room.mailbox.splice(0, room.mailbox.length - MAX_MAILBOX);
    }

    const saved = await this.#save(room, now);
    if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
    return Response.json({ n });
  }

  async #event(room, body, now) {
    if (room.status === "waiting") return Response.json({ error: "waiting" }, { status: 409 });
    room.seats[body.seat].lastSeenAt = now;
    if (room.status === "over") {
      await this.#save(room, now);
      return Response.json({ status: room.status, result: room.result, drawOffer: room.drawOffer });
    }

    const type = body.type;
    if (type === "resign") {
      room.status = "over";
      room.result = { winnerColor: opposite(body.seat), reason: "resign" };
      room.drawOffer = null;
    } else if (type === "draw") {
      if (body.action === "offer") {
        room.drawOffer = { by: body.seat, at: now };
      } else if (body.action === "accept") {
        if (!room.drawOffer || room.drawOffer.by !== opposite(body.seat)) {
          return Response.json({ error: "no-draw-offer" }, { status: 409 });
        }
        room.status = "over";
        room.result = { winnerColor: null, reason: "draw" };
        room.drawOffer = null;
      } else if (body.action === "decline") {
        if (room.drawOffer && room.drawOffer.by === opposite(body.seat)) {
          room.drawOffer = null;
        }
      } else {
        return Response.json({ error: "bad-request" }, { status: 400 });
      }
    } else if (type === "claim-abandon") {
      const peer = room.seats[opposite(body.seat)];
      if (room.mode === "async") {
        if (!room.moveTimeoutMs || room.turn === body.seat) {
          return Response.json({ error: "too-early" }, { status: 403 });
        }
        const since = room.lastMoveAt || room.createdAt;
        if (now - since < room.moveTimeoutMs) {
          return Response.json({ error: "too-early" }, { status: 403 });
        }
      } else {
        const lastActive = Math.max(peer?.lastSeenAt || 0, room.lastMoveAt || 0, room.createdAt);
        if (now - lastActive < (room.abandonAfterMs || DEFAULT_LIVE_ABANDON_MS)) {
          return Response.json({ error: "too-early" }, { status: 403 });
        }
      }
      room.status = "over";
      room.result = { winnerColor: body.seat, reason: "abandon" };
      room.drawOffer = null;
    } else {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }

    room.synced = {};
    const saved = await this.#save(room, now);
    if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
    return Response.json({ status: room.status, result: room.result, drawOffer: room.drawOffer });
  }

  /**
   * The seat has seen the final result. When both seats confirm, the room is deleted now;
   * otherwise the room expires CONFIRMED_RETENTION_MS after the first confirm (if the game is over).
   */
  /** Creator only (the sole seat of a waiting room): delete an invite nobody joined and no move was played. */
  async #cancel(room) {
    // Cancel is for the creator while the seat is still open: a first move the host played does not block it.
    if (room.status !== "waiting") return Response.json({ error: "not-cancellable" }, { status: 409 });
    await this.#destroy();
    await this.#unlist(room);
    return Response.json({ deleted: true });
  }

  async #confirm(room, body, now) {
    if (room.status === "waiting") return Response.json({ error: "waiting" }, { status: 409 });
    room.confirmed = { ...(room.confirmed || {}), [body.seat]: now };
    if (room.confirmed[opposite(body.seat)]) {
      await this.#destroy();
      return Response.json({ deleted: true, peerConfirmed: true });
    }
    if (room.status === "over" && !room.confirmedAt) room.confirmedAt = now;
    const saved = await this.#save(room, now);
    if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
    return Response.json({ deleted: false, peerConfirmed: false });
  }

  async #summary(room, body) {
    const peer = room.seats[opposite(body.seat)];
    return Response.json({
      id: room.id,
      found: Number.isInteger(room.rev),
      mode: room.mode,
      ruleset: room.ruleset,
      rev: Number.isInteger(room.rev) ? room.rev : 0,
      turn: room.turn,
      status: room.status,
      result: room.result,
      lastMoveAt: room.lastMoveAt,
      // The other seat is taken once someone joined; the lobby uses this to stop showing "seat open".
      peer: publicSeat(peer),
      peerLastSeenAt: peer ? peer.lastSeenAt || 0 : 0
    });
  }
}
