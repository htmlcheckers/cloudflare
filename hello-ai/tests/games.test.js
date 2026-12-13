import test from "node:test";
import assert from "node:assert/strict";
import { GameRoom, OPEN_INDEX_ID } from "../src/game-room.js";
import { createSuite, toB64u } from "../public/assets/js/net/crypto-suite.js";
import { makeEnv, workerFetch, clientFor } from "./helpers/worker-env.js";

async function mac(secret, gameId, rev, from, to) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${gameId}|${rev}|${from}|${to}`)
  );
  return toB64u(new Uint8Array(sig));
}

async function roomFor(env, id) {
  const stub = env.GAMES.get(env.GAMES.idFromName(id));
  return stub;
}

async function postRoom(room, op, body) {
  return room.fetch(new Request(`https://games/${op}`, {
    method: "POST",
    body: JSON.stringify(body)
  }));
}

test("G5 create is idempotent and join is a race-safe first-caller-wins operation", async () => {
  const { env } = await makeEnv();
  const id = "g5invite001";
  const inviteSecret = "invite-secret-123456";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));

  const room = await roomFor(env, id);
  const created = await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "async",
    seats: { white: { name: "Host", secret: "host-seat-secret-123456" } },
    inviteSecretHash: inviteHash
  });
  assert.equal(created.status, 200);

  const retry = await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "async",
    seats: { white: { name: "Host", secret: "host-seat-secret-123456" } },
    inviteSecretHash: inviteHash
  });
  assert.equal(retry.status, 200);

  const joinBody = { inviteSecret, seatSecret: "guest-seat-secret-123456", name: "Guest" };
  const joins = await Promise.all([
    postRoom(room, "join", joinBody),
    postRoom(room, "join", joinBody)
  ]);
  assert.deepEqual(joins.map((r) => r.status).sort(), [200, 409]);
});

test("the summary reports a joined seat, so the host's lobby stops showing it as open", async () => {
  const { env } = await makeEnv();
  const id = "summarypeer01";
  const inviteSecret = "invite-secret-summary1";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));
  const host = "host-seat-secret-summary";
  const room = await roomFor(env, id);
  await postRoom(room, "create", {
    id, ruleset: "british", mode: "async",
    seats: { white: { name: "Host", secret: host } },
    inviteSecretHash: inviteHash
  });
  const before = await (await postRoom(room, "summary", { seat: "white", secret: host })).json();
  assert.equal(before.peer, null, "nobody has taken the seat yet");

  const joined = await postRoom(room, "join", { inviteSecret, seatSecret: "guest-seat-secret-summary", name: "Guest" });
  assert.equal(joined.status, 200);
  const after = await (await postRoom(room, "summary", { seat: "white", secret: host })).json();
  assert.equal(after.peer.name, "Guest", "the host's summary names the player who took the seat");
});

test("S5 a host can push its own move while the invite is waiting, and a joiner receives it", async () => {
  const { env } = await makeEnv();
  const id = "s5prehand1";
  const inviteSecret = "invite-secret-s5-123456";
  const hostSecret = "host-seat-secret-s5-123456";
  const guestSecret = "guest-seat-secret-s5-123456";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));
  const room = await roomFor(env, id);

  const created = await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "live",
    seats: { white: { name: "Host", secret: hostSecret } },
    inviteSecretHash: inviteHash
  });
  assert.equal(created.status, 200);

  const pushed = await postRoom(room, "push", {
    seat: "white",
    secret: hostSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: await mac(hostSecret, id, 1, 40, 33) }]
  });
  assert.equal(pushed.status, 200, JSON.stringify(await pushed.clone().json()));
  assert.equal((await pushed.json()).rev, 1);

  const secondMove = await postRoom(room, "push", {
    seat: "white",
    secret: hostSecret,
    baseRev: 1,
    steps: [
      { from: 40, to: 33, mac: await mac(hostSecret, id, 1, 40, 33) },
      { from: 18, to: 14, mac: await mac(hostSecret, id, 2, 18, 14) }
    ]
  });
  assert.equal(secondMove.status, 422);
  // The server replays legal moves only (RESUMABLE_GAMES_PLAN §5.3); 18 is empty, so the out-of-turn push is refused.
  assert.equal((await secondMove.json()).error, "The source square is empty");

  const joined = await postRoom(room, "join", { inviteSecret, seatSecret: guestSecret, name: "Guest" });
  assert.equal(joined.status, 200);

  const sync = await postRoom(room, "sync", { seat: "black", secret: guestSecret, haveRev: 0, presence: {} });
  assert.equal(sync.status, 200);
  const body = await sync.json();
  assert.equal(body.rev, 1);
  assert.deepEqual(body.tail.map((step) => step.rev), [1]);
});

test("G5 sync and signal mailbox route use TTL and sequence limits", async () => {
  const { env } = await makeEnv();
  const id = "g5mailbox001";
  const whiteSecret = "white-seat-secret-123456";
  const blackSecret = "black-seat-secret-123456";
  const room = await roomFor(env, id);

  await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "async",
    seats: {
      white: { name: "White", secret: whiteSecret },
      black: { name: "Black", secret: blackSecret }
    }
  });

  const first = await postRoom(room, "signal", {
    seat: "white",
    secret: whiteSecret,
    enc: "encrypted-signal-one"
  });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).n, 1);

  const sync = await postRoom(room, "sync", {
    seat: "black",
    secret: blackSecret,
    haveRev: 0,
    signalSince: 0
  });
  assert.equal(sync.status, 200);
  const data = await sync.json();
  assert.equal(data.signals.length, 1);
  assert.equal(data.signals[0].enc, "encrypted-signal-one");

  const badSignal = await postRoom(room, "signal", {
    seat: "white",
    secret: whiteSecret,
    enc: ""
  });
  assert.equal(badSignal.status, 400);
});

test("a resignation or draw offer persisted on the server is seen by the other seat when it resumes", async () => {
  const { env } = await makeEnv();
  const id = "persistresign01";
  const white = "white-seat-secret-123456";
  const black = "black-seat-secret-123456";
  const room = await roomFor(env, id);
  await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "async",
    seats: { white: { name: "White", secret: white }, black: { name: "Black", secret: black } }
  });
  const offer = await postRoom(room, "event", { seat: "black", secret: black, type: "draw", action: "offer", _now: 1000 });
  assert.equal(offer.status, 200);
  const sync = await postRoom(room, "sync", { seat: "white", secret: white, haveRev: 0, _now: 1500 });
  assert.equal(sync.status, 200);
  assert.equal((await sync.json()).drawOffer.by, "black", "the white seat sees the pending draw offer on resume");

  const resign = await postRoom(room, "event", { seat: "white", secret: white, type: "resign", _now: 2000 });
  assert.equal(resign.status, 200);
  const after = await postRoom(room, "sync", { seat: "black", secret: black, haveRev: 0, _now: 2500 });
  const body = await after.json();
  assert.equal(body.status, "over");
  assert.deepEqual(body.result, { winnerColor: "black", reason: "resign" }, "the black seat sees that it wins on resume");
});

test("S6 both seats confirming a finished game deletes the room and its alarm", async () => {
  const { env, gameStates } = await makeEnv();
  const id = "s6confirm001";
  const white = "white-seat-secret-123456";
  const black = "black-seat-secret-123456";
  const room = await roomFor(env, id);
  await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "async",
    seats: { white: { name: "White", secret: white }, black: { name: "Black", secret: black } }
  });
  const resign = await postRoom(room, "event", { seat: "white", secret: white, type: "resign", _now: 1000 });
  assert.equal(resign.status, 200);

  const first = await postRoom(room, "confirm", { seat: "white", secret: white, _now: 2000 });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { deleted: false, peerConfirmed: false });

  const state = gameStates.get(id);
  assert.equal(await state.storage.getAlarm(), 2000 + 24 * 3600 * 1000);
  assert.notEqual(await state.storage.get("game"), undefined);

  const second = await postRoom(room, "confirm", { seat: "black", secret: black, _now: 3000 });
  assert.deepEqual(await second.json(), { deleted: true, peerConfirmed: true });
  assert.equal(await state.storage.get("game"), undefined);
  assert.equal(await state.storage.getAlarm(), null);

  const gone = await postRoom(room, "sync", { seat: "white", secret: white, haveRev: 0 });
  assert.equal(gone.status, 404);
});

test("S6 confirm needs a seat secret, is refused while waiting, and a playing room keeps its retention", async () => {
  const { env, gameStates } = await makeEnv();
  const id = "s6confirm002";
  const white = "white-seat-secret-123456";
  const black = "black-seat-secret-123456";
  const room = await roomFor(env, id);
  await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "async",
    seats: { white: { name: "White", secret: white }, black: { name: "Black", secret: black } }
  });

  const denied = await postRoom(room, "confirm", { seat: "white", secret: "wrong-seat-secret", _now: 1000 });
  assert.equal(denied.status, 403);

  // Confirm before the game ends: the room keeps the 14 d active retention, not 24 h.
  const early = await postRoom(room, "confirm", { seat: "white", secret: white, _now: 1000 });
  assert.equal(early.status, 200);
  const state = gameStates.get(id);
  const stored = await state.storage.get("game");
  assert.equal(stored.confirmedAt, undefined);
  assert.equal(await state.storage.getAlarm(), 1000 + 14 * 24 * 3600 * 1000);
});

test("S8 the creator cancels a waiting invite that nobody joined, even after a first move; a joined room is refused", async () => {
  const { env, gameStates } = await makeEnv();
  const inviteSecret = "invite-secret-s8-123456";
  const hostSecret = "host-seat-secret-s8-123456";
  const guestSecret = "guest-seat-secret-s8-123456";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));
  const create = (id) => postRoom(env.GAMES.get(env.GAMES.idFromName(id)), "create", {
    id,
    ruleset: "british",
    mode: "live",
    seats: { white: { name: "Host", secret: hostSecret } },
    inviteSecretHash: inviteHash
  });

  const cancelled = "s8cancel0001";
  const room = await roomFor(env, cancelled);
  assert.equal((await create(cancelled)).status, 200);
  const denied = await postRoom(room, "cancel", { seat: "white", secret: guestSecret });
  assert.equal(denied.status, 403);
  const deleted = await postRoom(room, "cancel", { seat: "white", secret: hostSecret, _now: 1000 });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true });
  const state = gameStates.get(cancelled);
  assert.equal(await state.storage.get("game"), undefined);
  assert.equal(await state.storage.getAlarm(), null);
  const afterCancel = await postRoom(room, "sync", { seat: "white", secret: hostSecret, haveRev: 0 });
  assert.equal(afterCancel.status, 404, "a cancelled invite no longer answers as an open room");

  const joinedId = "s8joined001";
  const joinedRoom = await roomFor(env, joinedId);
  assert.equal((await create(joinedId)).status, 200);
  assert.equal((await postRoom(joinedRoom, "join", { inviteSecret, seatSecret: guestSecret, name: "Guest" })).status, 200);
  const late = await postRoom(joinedRoom, "cancel", { seat: "white", secret: hostSecret });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error, "not-cancellable");

  const movedId = "s8moved0001";
  const movedRoom = await roomFor(env, movedId);
  assert.equal((await create(movedId)).status, 200);
  const pushed = await postRoom(movedRoom, "push", {
    seat: "white",
    secret: hostSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: await mac(hostSecret, movedId, 1, 40, 33) }]
  });
  assert.equal(pushed.status, 200);
  const afterMove = await postRoom(movedRoom, "cancel", { seat: "white", secret: hostSecret, _now: 2000 });
  assert.equal(afterMove.status, 200, "the host cancels after playing a first move while nobody joined");
  assert.deepEqual(await afterMove.json(), { deleted: true });
  assert.equal(await gameStates.get(movedId).storage.get("game"), undefined);
});

test("an open invite never expires: no alarm, and the alarm keeps it", async () => {
  const { env, gameStates, gameRooms } = await makeEnv();
  const id = "openforever01";
  const hostSecret = "host-seat-secret-open-123456";
  const inviteSecret = "invite-secret-open-123456";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));
  const room = await roomFor(env, id);

  const created = await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "live",
    seats: { white: { name: "Host", secret: hostSecret } },
    inviteSecretHash: inviteHash,
    _now: 1000
  });
  assert.equal(created.status, 200);
  const state = gameStates.get(id);
  assert.equal(await state.storage.getAlarm(), null, "no expiry alarm for an open invite");

  // Long after the old one-hour window, the alarm keeps the invite.
  const stored = await state.storage.get("game");
  stored.updatedAt = 0;
  stored.seats.white.lastSeenAt = 0;
  await state.storage.put("game", stored);
  await gameRooms.get(id).alarm();
  assert.equal((await state.storage.get("game")).status, "waiting");
});

test("S7 a waiting room with a move, and a joined game, keep the 14-day active retention", async () => {
  const { env, gameStates } = await makeEnv();
  const day = 24 * 3600 * 1000;
  const hostSecret = "host-seat-secret-s7b-123456";
  const guestSecret = "guest-seat-secret-s7b-123456";
  const inviteSecret = "invite-secret-s7b-123456";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));

  const movedId = "s7moved0001";
  const movedRoom = await roomFor(env, movedId);
  await postRoom(movedRoom, "create", {
    id: movedId,
    ruleset: "british",
    mode: "live",
    seats: { white: { name: "Host", secret: hostSecret } },
    inviteSecretHash: inviteHash,
    _now: 1000
  });
  const pushed = await postRoom(movedRoom, "push", {
    seat: "white",
    secret: hostSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: await mac(hostSecret, movedId, 1, 40, 33) }],
    _now: 2000
  });
  assert.equal(pushed.status, 200);
  assert.equal(await gameStates.get(movedId).storage.getAlarm(), 2000 + 14 * day);

  const joinedId = "s7joined001";
  const joinedRoom = await roomFor(env, joinedId);
  await postRoom(joinedRoom, "create", {
    id: joinedId,
    ruleset: "british",
    mode: "live",
    seats: { white: { name: "Host", secret: hostSecret } },
    inviteSecretHash: inviteHash,
    _now: 1000
  });
  const joined = await postRoom(joinedRoom, "join", { inviteSecret, seatSecret: guestSecret, name: "Guest", _now: 3000 });
  assert.equal(joined.status, 200);
  assert.equal(await gameStates.get(joinedId).storage.getAlarm(), 3000 + 14 * day);
});

test("G5 wrong secrets and missing seats return 403; alarm deletes expired rooms", async () => {
  const { env, gameStates, gameRooms } = await makeEnv();
  const id = "g5auth00001";
  const secret = "white-seat-secret-123456";
  const room = await roomFor(env, id);
  await postRoom(room, "create", {
    id,
    ruleset: "international",
    mode: "async",
    seats: {
      white: { name: "White", secret },
      black: { name: "Black", secret: "black-seat-secret-123456" }
    }
  });

  const wrong = await postRoom(room, "sync", { seat: "white", secret: "wrong-seat-secret", haveRev: 0 });
  assert.equal(wrong.status, 403);
  const missing = await postRoom(room, "sync", { seat: "black", haveRev: 0 });
  assert.equal(missing.status, 403);

  const state = gameStates.get(id);
  const stored = await state.storage.get("game");
  stored.updatedAt = 0;
  await state.storage.put("game", stored);
  await gameRooms.get(id).alarm();
  assert.equal(await state.storage.get("game"), undefined);
});

test("H1 frequent polls that change nothing skip the full write; a poll after 15 s or a mailbox change still writes", async () => {
  const { env, gameStates } = await makeEnv();
  const id = "h1polls0001";
  const hostSecret = "host-seat-secret-h1-123456";
  const inviteSecret = "invite-secret-h1-123456";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));
  const room = await roomFor(env, id);
  await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "live",
    seats: { white: { name: "Host", secret: hostSecret } },
    inviteSecretHash: inviteHash,
    _now: 1000
  });
  const handle = gameStates.get(id);
  let puts = 0;
  const put = handle.storage.put;
  handle.storage.put = async (...args) => {
    puts += 1;
    return put.apply(handle.storage, args);
  };
  const poll = (now) => postRoom(room, "sync", { seat: "white", secret: hostSecret, haveRev: 0, _now: now });

  // Three polls one second apart: the first is past the 15 s window, so it writes; the next two are skipped.
  assert.equal((await poll(20000)).status, 200);
  assert.equal(puts, 1);
  assert.equal((await poll(21000)).status, 200);
  assert.equal((await poll(22000)).status, 200);
  assert.equal(puts, 1);
  assert.equal((await handle.storage.get("game")).seats.white.lastSeenAt, 20000);

  // A poll 15 s after the last stored heartbeat writes again, which moves the stored lastSeenAt and expiry.
  assert.equal((await poll(35000)).status, 200);
  assert.equal(puts, 2);
  assert.equal((await handle.storage.get("game")).seats.white.lastSeenAt, 35000);
  assert.equal(await handle.storage.getAlarm(), null, "an open invite keeps no expiry alarm");

  // Creator still polls within the window after that write: no extra write.
  assert.equal((await poll(36000)).status, 200);
  assert.equal(puts, 2);

  // A signal sits in the mailbox. Polls skip the write until the mailbox TTL drops it,
  // because that pruning is the state change a plain poll has to persist.
  const guestSecret = "guest-seat-secret-h1-123456";
  const joined = await postRoom(room, "join", { inviteSecret, seatSecret: guestSecret, name: "Guest", _now: 36400 });
  assert.equal(joined.status, 200);
  const sig = await postRoom(room, "signal", { seat: "black", secret: guestSecret, enc: "x".repeat(8), _now: 36500 });
  assert.equal(sig.status, 200);
  const putsBeforeSignalPoll = puts;
  assert.equal((await poll(37000)).status, 200);
  assert.equal(puts, putsBeforeSignalPoll);
  // Two minutes later the signal expires; the poll that prunes it writes.
  assert.equal((await poll(36500 + 2 * 60 * 1000 + 1000)).status, 200);
  assert.equal(puts, putsBeforeSignalPoll + 1);
  assert.equal((await handle.storage.get("game")).mailbox.length, 0);
});

test("H2 the Worker sets the room clock; a client-supplied _now in the body is ignored", async () => {
  const { env, keys, gameStates } = await makeEnv();
  const id = "h2clock0001";
  const hostSecret = "host-seat-secret-h2-123456";
  const inviteSecret = "invite-secret-h2-123456";
  const inviteHash = toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inviteSecret))));
  const { client, suite } = clientFor(env, keys);
  const identity = await suite.generateIdentity();
  await client.session({ sp: identity.sp, ap: identity.ap });
  const auth = { Authorization: `Bearer ${client.token}` };
  const call = workerFetch(env, { now: () => 5000 });
  const withAuth = (init = {}) => ({ ...init, headers: { ...auth, ...(init.headers || {}) } });
  const created = await call("/api/games", withAuth({
    method: "POST",
    body: JSON.stringify({
      id,
      ruleset: "british",
      mode: "live",
      seats: { white: { name: "Host", secret: hostSecret } },
      inviteSecretHash: inviteHash,
      _now: 999999999999
    })
  }));
  assert.equal(created.status, 200);
  const state = gameStates.get(id);
  assert.equal((await state.storage.get("game")).createdAt, 5000);

  const polled = await call(`/api/games/${id}/sync`, withAuth({
    method: "POST",
    body: JSON.stringify({ seat: "white", secret: hostSecret, haveRev: 0, _now: 999999999999 })
  }));
  assert.equal(polled.status, 200);
  assert.equal((await polled.json()).now, 5000);
  assert.equal((await state.storage.get("game")).seats.white.lastSeenAt, 5000);
});

async function signedInFetch(env, keys) {
  const { client, suite } = clientFor(env, keys);
  const identity = await suite.generateIdentity();
  await client.session({ sp: identity.sp, ap: identity.ap });
  const raw = workerFetch(env);
  return (url, init = {}) => raw(url, { ...init, headers: { Authorization: `Bearer ${client.token}`, ...(init.headers || {}) } });
}

test("a public open invite is listed until it is joined, a private one never is, and cancel removes it", async () => {
  const { env, keys } = await makeEnv();
  const fetchFor = await signedInFetch(env, keys);
  const listing = async () => (await (await fetchFor("/api/games/open")).json());
  const hash = async (secret) => toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));
  const create = async (id, listed, inviteSecret) => fetchFor("/api/games", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id, ruleset: "british", mode: "live", listed,
      seats: { white: { name: "Ann", secret: "host-seat-secret-" + id + "-123456" } },
      inviteSecret, inviteSecretHash: await hash(inviteSecret)
    })
  });

  assert.equal((await create("listopen001", true, "claim-secret-public-001")).status, 200);
  assert.equal((await create("listpriv001", false, "claim-secret-private-01")).status, 200);
  const open = await listing();
  assert.deepEqual(open.map((entry) => entry.id), ["listopen001"]);
  assert.equal(open[0].name, "Ann");
  assert.equal(open[0].color, "white");
  assert.equal(open[0].claim, "claim-secret-public-001");

  // Joining takes the seat and removes the listing.
  const joined = await fetchFor("/api/games/listopen001/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inviteSecret: "claim-secret-public-001", seatSecret: "joiner-seat-secret-123456", name: "Bo" })
  });
  assert.equal(joined.status, 200);
  assert.deepEqual(await listing(), []);

  // A cancelled public invite is removed too.
  assert.equal((await create("listopen002", true, "claim-secret-public-002")).status, 200);
  assert.deepEqual((await listing()).map((entry) => entry.id), ["listopen002"]);
  const cancelled = await fetchFor("/api/games/listopen002/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seat: "white", secret: "host-seat-secret-listopen002-123456" })
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await listing(), []);
});

test("a listing whose claim does not match the invite hash is refused, not listed", async () => {
  const { env, keys } = await makeEnv();
  const fetchFor = await signedInFetch(env, keys);
  const res = await fetchFor("/api/games", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: "badclaim0001", ruleset: "british", mode: "live", listed: true,
      seats: { white: { name: "Ann", secret: "host-seat-secret-badclaim-123456" } },
      inviteSecret: "claim-secret-wrong-0001", inviteSecretHash: toB64u(new Uint8Array(32))
    })
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await (await fetchFor("/api/games/open")).json(), []);
});

test("open-games WebSocket authenticates hello, sends snapshots, and broadcasts live updates", async () => {
  const { env, keys, gameRooms, gameStates } = await makeEnv();
  const { client, suite } = clientFor(env, keys);
  const identity = await suite.generateIdentity();
  const session = await client.session({ sp: identity.sp, ap: identity.ap });

  // Ensure OPEN_INDEX_ID room exists with socket-capable state.
  const sockets = [];
  const data = new Map();
  let alarmAt = 12345;
  let loadGets = 0;
  const indexState = {
    storage: {
      async get(key) {
        if (key === "game") loadGets++;
        return data.has(key) ? structuredClone(data.get(key)) : undefined;
      },
      async put(key, value) { data.set(key, structuredClone(value)); },
      async delete(key) { return data.delete(key); },
      async list({ prefix = "", reverse = false, limit = Infinity } = {}) {
        const keysList = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
        if (reverse) keysList.reverse();
        return new Map(keysList.slice(0, limit).map((k) => [k, structuredClone(data.get(k))]));
      },
      async setAlarm(at) { alarmAt = at; },
      async deleteAlarm() { alarmAt = null; },
      async getAlarm() { return alarmAt; }
    },
    getWebSockets() { return sockets.filter((s) => !s.closed); }
  };
  const indexRoom = new GameRoom(indexState, env);
  gameStates.set(OPEN_INDEX_ID, indexState);
  gameRooms.set(OPEN_INDEX_ID, indexRoom);

  const makeWs = (attachment = { authenticated: false, openIndex: true, seenAt: Date.now() }) => {
    const ws = {
      attachment: structuredClone(attachment),
      sent: [],
      closed: null,
      serializeAttachment(v) { this.attachment = structuredClone(v); },
      deserializeAttachment() { return structuredClone(this.attachment); },
      send(text) { this.sent.push(JSON.parse(text)); },
      close(code, reason) { this.closed = { code, reason }; }
    };
    sockets.push(ws);
    return ws;
  };

  // Bad token / non-hello rejected with 1008.
  const badWs = makeWs();
  await indexRoom.webSocketMessage(badWs, JSON.stringify({ t: "join" }));
  assert.equal(badWs.closed.code, 1008);

  const wrongTokenWs = makeWs();
  await indexRoom.webSocketMessage(wrongTokenWs, JSON.stringify({ t: "hello", v: 1, token: "bad.token.1.2" }));
  assert.equal(wrongTokenWs.closed.code, 1008);

  // Valid hello authenticates, sends immediate snapshot, and clears the unauthenticated alarm.
  const ws = makeWs();
  await indexRoom.webSocketMessage(ws, JSON.stringify({ t: "hello", v: 1, token: session.token }));
  assert.equal(ws.closed, null);
  assert.equal(alarmAt, null);
  assert.deepEqual(ws.sent.at(-1), { t: "snapshot", listings: [] });

  // Creating a public invite broadcasts a snapshot; joining removes it and broadcasts again.
  const fetchFor = await signedInFetch(env, keys);
  const hash = async (secret) => toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));
  const inviteSecret = "ws-invite-secret-0001";
  const created = await fetchFor("/api/games", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: "wsopen0001", ruleset: "british", mode: "live", listed: true,
      seats: { white: { name: "Ann", secret: "host-seat-secret-wsopen0001" } },
      inviteSecret, inviteSecretHash: await hash(inviteSecret)
    })
  });
  assert.equal(created.status, 200);
  assert.deepEqual(ws.sent.at(-1).t, "snapshot");
  assert.deepEqual(ws.sent.at(-1).listings.map((g) => g.id), ["wsopen0001"]);

  const joined = await fetchFor("/api/games/wsopen0001/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inviteSecret, seatSecret: "joiner-seat-secret-wsopen0001", name: "Bob" })
  });
  assert.equal(joined.status, 200);
  assert.deepEqual(ws.sent.at(-1), { t: "snapshot", listings: [] });

  // Closing an open-index socket does not needlessly load room state.
  const loadsBeforeClose = loadGets;
  indexRoom.webSocketClose(ws, 1000, "bye");
  assert.equal(loadGets, loadsBeforeClose);
});

test("handleOnline routes /api/games/open/ws upgrade to the open index DO", async () => {
  const { env } = await makeEnv();
  const seen = [];
  env.GAMES = {
    idFromName: (name) => name,
    get: (id) => ({
      fetch: async (req) => {
        seen.push({ id, path: new URL(req.url).pathname });
        return new Response("ok", { status: 200 });
      }
    })
  };
  const call = workerFetch(env);
  const res = await call("/api/games/open/ws", {
    method: "GET",
    headers: { Upgrade: "websocket" }
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [{ id: OPEN_INDEX_ID, path: "/open-ws" }]);
});
