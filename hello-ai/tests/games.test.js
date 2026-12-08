import test from "node:test";
import assert from "node:assert/strict";
import { GameRoom } from "../src/game-room.js";
import { toB64u } from "../public/assets/js/net/crypto-suite.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";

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

test("G5 push verifies MACs, replay, stale revisions, duplicates, and game over", async () => {
  const { env } = await makeEnv();
  const id = "g5push0001";
  const whiteSecret = "white-seat-secret-123456";
  const blackSecret = "black-seat-secret-123456";
  const room = await roomFor(env, id);

  const created = await postRoom(room, "create", {
    id,
    ruleset: "british",
    mode: "live",
    seats: {
      white: { name: "White", secret: whiteSecret },
      black: { name: "Black", secret: blackSecret }
    }
  });
  assert.equal(created.status, 200);

  const bad = await postRoom(room, "push", {
    seat: "white",
    secret: whiteSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: "bad" }]
  });
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).error, "bad-mac");

  const moveMac = await mac(whiteSecret, id, 1, 40, 33);
  const pushed = await postRoom(room, "push", {
    seat: "white",
    secret: whiteSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: moveMac }]
  });
  assert.equal(pushed.status, 200, JSON.stringify(await pushed.clone().json()));
  assert.equal((await pushed.json()).rev, 1);

  const duplicate = await postRoom(room, "push", {
    seat: "white",
    secret: whiteSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: moveMac }]
  });
  assert.equal(duplicate.status, 200);

  const conflict = await postRoom(room, "push", {
    seat: "white",
    secret: whiteSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 34, mac: "irrelevant" }]
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "conflict");

  const illegal = await postRoom(room, "push", {
    seat: "black",
    secret: blackSecret,
    baseRev: 1,
    steps: [{ from: 10, to: 3, mac: await mac(blackSecret, id, 2, 10, 3) }]
  });
  assert.equal(illegal.status, 422);

  const resign = await postRoom(room, "event", {
    seat: "black",
    secret: blackSecret,
    type: "resign"
  });
  assert.equal(resign.status, 200);
  assert.equal((await resign.json()).result.reason, "resign");

  const afterOver = await postRoom(room, "push", {
    seat: "white",
    secret: whiteSecret,
    baseRev: 1,
    steps: [{ from: 18, to: 14, mac: await mac(whiteSecret, id, 2, 18, 14) }]
  });
  assert.equal(afterOver.status, 409);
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
    steps: [{ from: 18, to: 14, mac: await mac(hostSecret, id, 2, 18, 14) }]
  });
  assert.equal(secondMove.status, 422);
  assert.equal((await secondMove.json()).error, "missing-mover-secret");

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

test("S8 the creator cancels a waiting invite that nobody joined; a joined or moved room is refused", async () => {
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
  const afterMove = await postRoom(movedRoom, "cancel", { seat: "white", secret: hostSecret });
  assert.equal(afterMove.status, 409);
});

test("S7 a waiting invite with no joiner and no move expires 1 h after the creator's last poll", async () => {
  const { env, gameStates, gameRooms } = await makeEnv();
  const id = "s7waiting001";
  const hostSecret = "host-seat-secret-s7-123456";
  const inviteSecret = "invite-secret-s7-123456";
  const hour = 3600 * 1000;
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
  assert.equal(await state.storage.getAlarm(), 1000 + hour);

  // Each creator poll moves the expiry forward from that poll.
  const polled = await postRoom(room, "sync", { seat: "white", secret: hostSecret, haveRev: 0, _now: 600000 });
  assert.equal(polled.status, 200);
  assert.equal(await state.storage.getAlarm(), 600000 + hour);

  // Creator gone for over an hour: the alarm deletes the room.
  const stored = await state.storage.get("game");
  stored.seats.white.lastSeenAt = 0;
  stored.updatedAt = 0;
  await state.storage.put("game", stored);
  await gameRooms.get(id).alarm();
  assert.equal(await state.storage.get("game"), undefined);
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
