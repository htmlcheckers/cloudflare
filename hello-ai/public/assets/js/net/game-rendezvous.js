import { RoomSocket } from "./room-socket.js";

// Polling only happens while alone (no game channel): one sync every 30 s,
// or every 5 s while the opponent is likely around (see #likelyPeerAround).
const DEFAULT_POLL_MS = 30000;
const DEFAULT_ACTIVE_POLL_MS = 5000;
const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const MAX_SDP_LENGTH = 12000;
const MAX_SEEN_SIGNALS = 512;
// Room socket drops allowed per lost-connection episode before falling back to polling only.
const MAX_ROOM_SOCKET_FAILURES = 2;

const defaultClock = {
  now: () => Date.now(),
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  }
};

function aad(gameId, from, to, type, cid) {
  return `game-signal-v1|${gameId}|${from}|${to}|${type}|${cid}`;
}

function signalType(signal) {
  try {
    const envelope = JSON.parse(signal.enc);
    return envelope && typeof envelope.type === "string" ? envelope.type : null;
  } catch {
    return null;
  }
}

function validSignalId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

/**
 * Reconnects a resumed game through its Durable Object without starting the
 * lobby mesh. Signaling payloads are encrypted between the peers' certificates.
 */
export class GameRendezvous {
  constructor({
    games,
    suite,
    identity,
    connector,
    id,
    seat,
    secret,
    clock = defaultClock,
    pollMs = DEFAULT_POLL_MS,
    activePollMs = DEFAULT_ACTIVE_POLL_MS,
    peerFreshMs = 45000,
    offerRetryMs = 15000,
    getHaveRev = () => 0,
    api = null,
    wsEnabled = false,
    WebSocketCtor = globalThis.WebSocket,
    onSnapshot = () => {},
    onConnected = () => {},
    onStatus = () => {},
    onError = () => {}
  }) {
    if (!games || typeof games.sync !== "function" || typeof games.signal !== "function") {
      throw new TypeError("games sync and signal methods are required");
    }
    if (!suite || typeof suite.verifyCert !== "function" || typeof suite.sharedKey !== "function") {
      throw new TypeError("a crypto suite is required");
    }
    if (!identity || typeof identity.cert !== "string" || typeof identity.id !== "string") {
      throw new TypeError("a certified identity is required");
    }
    if (!connector || typeof connector.offer !== "function" || typeof connector.answer !== "function") {
      throw new TypeError("a game connector is required");
    }
    if (!validSignalId(id)) throw new TypeError("invalid game id");
    if (seat !== "white" && seat !== "black") throw new TypeError("seat must be white or black");
    if (typeof secret !== "string" || secret.length < 16) throw new TypeError("seat secret is required");
    if (!clock || typeof clock.now !== "function" || typeof clock.after !== "function") {
      throw new TypeError("clock.now and clock.after are required");
    }
    if (!Number.isFinite(pollMs) || pollMs <= 0) {
      throw new TypeError("pollMs must be a positive number");
    }

    this.games = games;
    this.suite = suite;
    this.identity = identity;
    this.connector = connector;
    this.id = id;
    this.seat = seat;
    this.secret = secret;
    this.clock = clock;
    this.pollMs = pollMs;
    this.activePollMs = activePollMs;
    this.snapshot = null;
    this.peerFreshMs = peerFreshMs;
    this.offerRetryMs = offerRetryMs;
    this.getHaveRev = getHaveRev;
    this.api = api;
    this.wsEnabled = wsEnabled === true && Boolean(api);
    this.WebSocketCtor = WebSocketCtor;
    this.room = null;
    this.wsFailures = 0;
    this.pollQueued = false;
    this.onSnapshot = onSnapshot;
    this.onConnected = onConnected;
    this.onStatus = onStatus;
    this.onError = onError;

    this.started = false;
    this.stopped = false;
    this.polling = false;
    this.connected = false;
    this.signalSince = 0;
    this.lastOfferAt = -Infinity;
    this.peerCert = "";
    this.peer = null;
    this.timer = null;
    this.pendingOffers = new Map();
    this.pendingAnswers = new Map();
    this.seenSignals = new Set();
  }

  start(initialSnapshot = null) {
    if (this.started) return Promise.resolve();
    this.started = true;
    this.stopped = false;
    this.#status("waiting-opponent");
    return (async () => {
      try {
        if (initialSnapshot) await this.#consume(initialSnapshot);
        if (await this.#openRoom()) return this.#scheduleNext();
        if (!initialSnapshot) return this.#schedule(0);
      } catch (error) {
        this.#error(error);
      }
      this.#scheduleNext();
    })();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.#cancelTimer();
    this.#cancelPending();
    this.#closeRoom();
  }

  connectionLost() {
    if (this.stopped || !this.connected) return;
    this.connected = false;
    this.lastOfferAt = -Infinity;
    this.wsFailures = 0;
    this.#status("waiting-opponent");
    // One poll at once to look for the opponent, then every pollMs while alone.
    this.#schedule(0);
    this.#openRoom();
  }

  /** Looks for the opponent now instead of waiting for the next timer (REVIEW §2.3: online, visible, wake). */
  kick() {
    if (this.stopped || this.connected || !this.started) return;
    this.#schedule(0);
    if (!this.room) this.#openRoom();
  }

  connectionRestored() {
    if (this.stopped) return;
    this.connected = true;
    this.#cancelPending();
    this.#cancelTimer();
    this.#closeRoom();
    this.#status("connected");
  }

  async #poll() {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      const snapshot = await this.games.sync(this.id, {
        seat: this.seat,
        secret: this.secret,
        haveRev: this.getHaveRev(),
        signalSince: this.signalSince,
        presence: { cert: this.identity.cert }
      });
      await this.#consume(snapshot);
    } catch (error) {
      // 404: the room is gone (an unclaimed invite expired, or it was deleted). Polling cannot recover it.
      if (error && error.status === 404) {
        this.#status("expired");
        this.#error(error);
        this.stop();
        return;
      }
      this.#status("offline");
      this.#error(error);
    } finally {
      this.#endSync();
    }
  }

  // Room socket (WEBSOCKET_SIGNALING_PROPOSAL §6): signals go over the socket when it is open,
  // the server pushes "something changed" and we answer with a REST sync. A blocked or dropped
  // socket only costs the push, not the polling.
  async #openRoom() {
    if (!this.wsEnabled || this.stopped || this.connected || this.room || this.wsFailures >= MAX_ROOM_SOCKET_FAILURES) return false;
    const room = new RoomSocket({
      api: this.api,
      WebSocketCtor: this.WebSocketCtor,
      onMessage: (message) => this.#onRoomMessage(room, message),
      onClose: () => this.#roomDropped(room)
    });
    this.room = room;
    let snapshot;
    try {
      snapshot = await room.connect({
        id: this.id,
        seat: this.seat,
        secret: this.secret,
        cert: this.identity.cert,
        haveRev: this.getHaveRev(),
        signalSince: this.signalSince
      });
    } catch {
      if (this.room === room) this.room = null;
      room.close();
      this.wsFailures++;
      return false;
    }
    if (this.room !== room || this.stopped) return false;
    await this.#applyRoomState(snapshot);
    return this.room === room;
  }

  #roomDropped(room) {
    if (this.room !== room) return;
    this.room = null;
    if (this.stopped || this.connected) return;
    this.wsFailures++;
    this.#requestPoll();
    this.#openRoom();
  }

  #closeRoom() {
    const room = this.room;
    this.room = null;
    if (room) room.close();
  }

  // The hello reply is a snapshot: consume it like a sync, unless a poll is already in flight.
  async #applyRoomState(snapshot) {
    if (this.polling) {
      this.pollQueued = true;
      return;
    }
    this.polling = true;
    this.#cancelTimer();
    try {
      await this.#consume(snapshot);
    } catch (error) {
      this.#error(error);
    } finally {
      this.#endSync();
    }
  }

  #onRoomMessage(room, message) {
    if (message.t !== "sig") return this.#requestPoll(room);
    this.#onRoomSignal(room, message).catch((error) => this.#error(error));
  }

  // A pushed signal is the same mailbox item a sync returns, so it goes through the same dedupe.
  // Without a verifiable peer record the sync path handles it instead.
  async #onRoomSignal(room, message) {
    if (this.room !== room || this.stopped || this.connected) return;
    const peer = this.snapshot && this.snapshot.peer;
    if (!peer || !Number.isInteger(message.n) || typeof message.enc !== "string") return this.#requestPoll(room);
    if (this.seenSignals.has(message.n)) return;
    this.#rememberSignal(message.n);
    await this.#receiveSignal({ n: message.n, enc: message.enc }, { ...peer, lastSeenAt: this.clock.now() });
  }

  #requestPoll(room) {
    if (room && this.room !== room) return;
    if (this.stopped || this.connected) return;
    if (this.polling) {
      this.pollQueued = true;
      return;
    }
    this.#cancelTimer();
    this.#poll();
  }

  #endSync() {
    this.polling = false;
    const queued = this.pollQueued;
    this.pollQueued = false;
    if (queued && !this.connected) return this.#requestPoll();
    this.#scheduleNext();
  }

  async #consume(snapshot) {
    if (this.stopped) return;
    this.snapshot = snapshot;
    await this.onSnapshot(snapshot);
    if (this.stopped) return;
    if (snapshot.status === "over") {
      this.stop();
      return;
    }
    const signals = Array.isArray(snapshot.signals) ? [...snapshot.signals].sort((a, b) => a.n - b.n) : [];
    // White cancels an offer when it retries, so an older offer in this batch can never be finished.
    const newestOffer = Math.max(-Infinity, ...signals
      .filter((signal) => Number.isInteger(signal.n) && signal.n > this.signalSince && signalType(signal) === "offer")
      .map((signal) => signal.n));
    for (const signal of signals) {
      if (!Number.isInteger(signal.n) || signal.n <= this.signalSince) continue;
      this.signalSince = Math.max(this.signalSince, signal.n);
      if (this.seenSignals.has(signal.n)) continue;
      this.#rememberSignal(signal.n);
      if (signal.n < newestOffer && signalType(signal) === "offer") continue;
      await this.#receiveSignal(signal, snapshot.peer);
      if (this.stopped) return;
    }

    const peer = await this.#freshPeer(snapshot.peer);
    if (!peer) {
      if (!this.connected) this.#status("waiting-opponent");
      return;
    }
    if (peer.cert !== this.peerCert) {
      this.peerCert = peer.cert;
      this.peer = peer;
      if (this.seat === "white" && !this.connected) {
        this.#cancelOffers();
        this.lastOfferAt = -Infinity;
      }
      if (this.seat === "black" && !this.connected) this.#cancelAnswers();
    } else {
      this.peer = peer;
    }
    if (this.seat === "white" && !this.connected) await this.#offerIfNeeded();
  }

  async #freshPeer(peer) {
    if (!peer || typeof peer.cert !== "string" || !peer.cert || !Number.isFinite(peer.lastSeenAt)) return null;
    const age = this.clock.now() - peer.lastSeenAt;
    if (age > this.peerFreshMs || age < -60000) return null;
    const identity = await this.suite.verifyCert(peer.cert);
    if (!identity || typeof identity.id !== "string" || typeof identity.ap !== "string") return null;
    return { ...identity, cert: peer.cert, name: peer.name || "Opponent", lastSeenAt: peer.lastSeenAt };
  }

  async #offerIfNeeded() {
    if (this.stopped || this.connected || !this.peer) return;
    if (this.pendingOffers.size) {
      if (this.clock.now() - this.lastOfferAt < this.offerRetryMs) return;
      this.#cancelOffers();
    }
    if (this.clock.now() - this.lastOfferAt < this.offerRetryMs) return;
    this.lastOfferAt = this.clock.now();
    const cid = this.suite.randomId(12);
    this.#status("connecting-peer");
    let offer;
    try {
      offer = await this.connector.offer(this.peer.id);
      if (this.stopped) {
        if (offer.cancel) offer.cancel();
        return;
      }
      this.pendingOffers.set(cid, offer);
      await this.#sendSignal("offer", cid, offer.sdp, this.peer);
    } catch (error) {
      if (offer && offer.cancel) offer.cancel();
      this.pendingOffers.delete(cid);
      this.#error(error);
    }
  }

  async #receiveSignal(signal, peerRecord) {
    if (this.stopped) return;
    let envelope;
    try {
      envelope = JSON.parse(signal.enc);
    } catch {
      return;
    }
    if (!envelope || envelope.v !== 1 || !["offer", "answer"].includes(envelope.type) ||
      typeof envelope.cid !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(envelope.cid) ||
      typeof envelope.box !== "string") return;
    const dedupeKey = `${envelope.type}:${envelope.cid}`;
    if (this.seenSignals.has(dedupeKey)) return;
    this.#rememberSignal(dedupeKey);
    if ((envelope.type === "offer" && this.seat !== "black") ||
      (envelope.type === "answer" && this.seat !== "white")) return;

    const peer = await this.#freshPeer(peerRecord);
    if (!peer) return;
    let payload;
    try {
      const key = await this.suite.sharedKey(this.identity, peer.ap);
      const plain = await this.suite.decrypt(key, envelope.box, aad(
        this.id, peer.id, this.identity.id, envelope.type, envelope.cid
      ));
      payload = JSON.parse(plain);
    } catch {
      return;
    }
    if (!payload || payload.v !== 1 || payload.gameId !== this.id ||
      payload.type !== envelope.type || payload.cid !== envelope.cid ||
      payload.from !== peer.id || payload.to !== this.identity.id ||
      typeof payload.sdp !== "string" || !payload.sdp || payload.sdp.length > MAX_SDP_LENGTH) return;

    if (payload.type === "offer") {
      await this.#answer(payload, peer);
    } else {
      await this.#finishOffer(payload, peer);
    }
  }

  async #sendSignal(type, cid, sdp, peer) {
    if (this.stopped) return;
    if (typeof sdp !== "string" || !sdp || sdp.length > MAX_SDP_LENGTH) {
      throw new Error("invalid-rendezvous-sdp");
    }
    const key = await this.suite.sharedKey(this.identity, peer.ap);
    const box = await this.suite.encrypt(key, JSON.stringify({
      v: 1,
      type,
      gameId: this.id,
      cid,
      from: this.identity.id,
      to: peer.id,
      sdp
    }), aad(this.id, this.identity.id, peer.id, type, cid));
    if (this.stopped) return;
    const enc = JSON.stringify({ v: 1, type, cid, box });
    // The server stores a socket signal in the same mailbox as REST, so the peer still gets it on sync.
    if (this.room && this.room.send({ t: "sig", enc })) return;
    await this.games.signal(this.id, { seat: this.seat, secret: this.secret, enc });
  }

  async #answer(payload, peer) {
    if (this.stopped || this.pendingAnswers.has(payload.cid) || this.connected) return;
    // Only the newest offer can still be finished: cancel the answers it supersedes.
    for (const [cid, pending] of this.pendingAnswers) {
      if (pending.cancel) pending.cancel();
      this.pendingAnswers.delete(cid);
    }
    this.#status("connecting-peer");
    let answer;
    try {
      answer = await this.connector.answer(peer.id, payload.sdp);
      if (this.stopped) {
        if (answer.cancel) answer.cancel();
        return;
      }
      this.pendingAnswers.set(payload.cid, answer);
      await this.#sendSignal("answer", payload.cid, answer.sdp, peer);
      answer.channels.then(
        (channels) => {
          if (this.pendingAnswers.get(payload.cid) !== answer) return channels.close();
          this.pendingAnswers.delete(payload.cid);
          this.#connected(channels, peer, payload.cid);
        },
        (error) => {
          // A superseded or cancelled answer closes its connection on purpose; that is not a failure.
          if (this.pendingAnswers.get(payload.cid) !== answer) return;
          this.pendingAnswers.delete(payload.cid);
          if (answer.cancel) answer.cancel();
          if (!this.stopped) this.#error(error);
        }
      );
    } catch (error) {
      if (answer && answer.cancel) answer.cancel();
      if (this.pendingAnswers.get(payload.cid) === answer) this.pendingAnswers.delete(payload.cid);
      if (!this.stopped) this.#error(error);
    }
  }

  async #finishOffer(payload, peer) {
    if (this.stopped) return;
    const offer = this.pendingOffers.get(payload.cid);
    if (!offer || this.connected) return;
    this.pendingOffers.delete(payload.cid);
    try {
      const channels = await offer.finish(payload.sdp);
      this.#connected(channels, peer, payload.cid);
    } catch (error) {
      if (offer.cancel) offer.cancel();
      this.#error(error);
    }
  }

  #connected(channels, peer, cid) {
    if (this.stopped) {
      channels.close();
      return;
    }
    this.connected = true;
    this.#cancelPending();
    this.#cancelTimer();
    this.#closeRoom();
    this.#status("connected");
    try {
      this.onConnected({ channels, peer, cid });
    } catch (error) {
      channels.close();
      this.connected = false;
      this.#error(error);
    }
  }

  #rememberSignal(key) {
    this.seenSignals.add(key);
    while (this.seenSignals.size > MAX_SEEN_SIGNALS) {
      this.seenSignals.delete(this.seenSignals.values().next().value);
    }
  }

  #cancelOffers() {
    for (const offer of this.pendingOffers.values()) {
      if (offer.cancel) offer.cancel();
    }
    this.pendingOffers.clear();
  }

  #cancelAnswers() {
    for (const answer of this.pendingAnswers.values()) {
      if (answer.cancel) answer.cancel();
    }
    this.pendingAnswers.clear();
  }

  #cancelPending() {
    this.#cancelOffers();
    this.#cancelAnswers();
  }

  #scheduleNext() {
    // A connected game has no polling: moves and signals travel over the channel.
    if (this.connected) return;
    if (this.room) return this.#schedule(this.pollMs);
    this.#schedule(this.#likelyPeerAround() ? Math.min(this.pollMs, this.activePollMs) : this.pollMs);
  }

  // The opponent is probably around when the waiting room was created recently, the game moved
  // recently, or the peer was seen recently. Those are the moments a join, offer or answer lands.
  #likelyPeerAround() {
    const snapshot = this.snapshot;
    if (!snapshot) return false;
    const now = this.clock.now();
    const recent = (at) => Number.isFinite(at) && at > 0 && now - at <= ACTIVE_WINDOW_MS && now - at >= -60000;
    if (snapshot.status === "waiting" && recent(snapshot.createdAt)) return true;
    if (recent(snapshot.lastMoveAt)) return true;
    const peer = snapshot.peer;
    return Boolean(peer) && Number.isFinite(peer.lastSeenAt) && now - peer.lastSeenAt <= this.peerFreshMs && now - peer.lastSeenAt >= -60000;
  }

  #schedule(delay) {
    if (this.stopped) return;
    this.#cancelTimer();
    this.timer = this.clock.after(delay, () => {
      this.timer = null;
      this.#poll();
    });
  }

  #cancelTimer() {
    if (this.timer) this.timer();
    this.timer = null;
  }

  #status(status) {
    this.onStatus(status);
  }

  #error(error) {
    this.onError(error);
  }
}
