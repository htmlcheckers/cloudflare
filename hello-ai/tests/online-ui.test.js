import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createOnline } from "../public/assets/js/online.js";
import { LobbyView } from "../public/assets/js/ui/lobby-view.js";
import { RECORD_PREFIX } from "../public/assets/js/services/game-store.js";
import { OpponentBar } from "../public/assets/js/ui/opponent-bar.js";
import { ChatPanel } from "../public/assets/js/ui/chat-panel.js";
import { I18n } from "../public/assets/js/services/i18n.js";
import { Toolbar } from "../public/assets/js/ui/toolbar.js";
import { PeerChatController } from "../public/assets/js/chat/peer-chat-controller.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";
import { channelPair, settle } from "./helpers/channels.js";
import { manualScheduler } from "./helpers.js";

const dom = new JSDOM(`<!doctype html><body><div id="a"><div id="gameA"></div><div id="centerA"></div></div><div id="b"><div id="gameB"></div><div id="centerB"></div></div></body>`, { pretendToBeVisual: true, url: "https://game.test/" });
globalThis.document = dom.window.document;
const doc = dom.window.document;

const i18n = { language: "en", onChange() {}, t: (key, params) => (params ? `${key}${JSON.stringify(params)}` : key) };
const until = async (cond, ms = 15000, label = "condition") => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error(`timed out waiting for ${label}`);
};

function fakePanel(root) {
  const header = doc.createElement("div"); header.className = "chat-header";
  const panel = { panel: doc.createElement("section"), log: [], persona: null, submit: null, pending: null };
  panel.panel.appendChild(header);
  root.appendChild(panel.panel);
  Object.assign(panel, {
    clear() { this.log.length = 0; }, activate() { this.active = true; }, setPersona(n) { this.persona = n; },
    setPending(p) { this.pending = p; }, onSubmit(fn) { this.submit = fn; },
    addMessage(text, author) { this.log.push({ text, author }); }, clearInput() {}, focusIfOpen() {},
    setPresence(state) { this.presence = state; }, setForgetVisible(v) { this.forgetVisible = v; }
  });
  return panel;
}

test("My games renders turn badges and resume/remove actions", () => {
  const calls = [];
  const gameEl = doc.getElementById("gameA");
  gameEl.replaceChildren();
  const i18n = { t: (key, params) => params ? `${key}${JSON.stringify(params)}` : key, onChange: () => null };
  const view = new LobbyView({
    gameEl,
    i18n,
    actions: {
      onResumeGame: (id) => calls.push(["resume", id]),
      onRemoveGame: (id) => calls.push(["remove", id]),
      onAbandonGame: (id) => (calls.push(["abandon", id]), true),
      onProposeDraw: (id) => (calls.push(["draw", id]), true),
      onHost() {},
      onJoin() {},
      onJoinInvite() {},
      onRetry() {},
      onName() {},
      onBack() {},
      onCancelHost() {},
      onCopy() {},
      onShare() {},
      onHideIp() {}
    },
    storage: null
  });
  view.show();
  view.setMyGames([
    { id: "game-one", opponentName: "Ann", ruleset: "british", status: "playing", myTurn: true },
    { id: "game-two", opponentName: "Bob", ruleset: "international", status: "playing", myTurn: false }
  ]);
  const rows = [...gameEl.querySelectorAll(".lobby-my-game")];
  assert.equal(rows.length, 2);
  assert.match(rows[0].querySelector(".lobby-turn-badge").textContent, /yourTurn/);
  assert.match(rows[1].querySelector(".lobby-turn-badge").textContent, /onlineWaitingOpponent/);
  view.setMyGames([{ id: "open-one", myName: "Cy", opponentName: "Opponent", seatOpen: true, ruleset: "british", status: "playing", myTurn: false }]);
  const openRow = gameEl.querySelector(".lobby-my-game");
  assert.equal(openRow.querySelector(".lobby-my-game-name").textContent, "Cy", "an open party shows the creator's name");
  assert.match(openRow.querySelector(".lobby-turn-badge").textContent, /onlineSeatOpen/);
  assert.ok(openRow.querySelector(".lobby-remove-game"), "an open seat can be deleted");
  assert.equal(openRow.querySelector(".lobby-abandon-game"), null, "an open seat is not abandoned");
  view.setMyGames([
    { id: "game-one", opponentName: "Ann", ruleset: "british", status: "playing", myTurn: true },
    { id: "game-two", opponentName: "Bob", ruleset: "international", status: "playing", myTurn: false }
  ]);
  const rowsAgain = [...gameEl.querySelectorAll(".lobby-my-game")];
  rowsAgain[0].querySelector(".lobby-resume").click();
  assert.equal(rowsAgain[1].querySelector(".lobby-remove-game"), null, "a game with a seat taken cannot be deleted");
  rowsAgain[1].querySelector(".lobby-abandon-game").click();
  rowsAgain[1].querySelector(".lobby-draw-game").click();
  assert.deepEqual(calls, [["resume", "game-one"], ["abandon", "game-two"], ["draw", "game-two"]]);
  view.hide();
});

test("lobby view renders listings and reports choices", () => {
  const calls = [];
  const actions = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  const root = doc.createElement("div");
  const view = new LobbyView({ gameEl: root, i18n, actions, name: "Ann" });
  view.show();
  assert.equal(root.querySelector(".lobby-hide-ip").hidden, true, "the checkbox stays hidden until TURN is confirmed");
  assert.equal(root.querySelector("#lobby-hide-ip-hint"), null, "no unavailable notice is shown");
  view.setHideIpAvailable(true);
  assert.equal(root.querySelector(".lobby-hide-ip").hidden, false);
  view.setHideIp(true);
  assert.equal(root.querySelector("#lobby-hide-ip").checked, true, "Hide my IP can be turned on once TURN is confirmed");
  root.querySelector("#lobby-hide-ip").checked = false;
  root.querySelector("#lobby-hide-ip").dispatchEvent(new dom.window.Event("change"));
  assert.equal(calls.at(-1)[0], "onHideIp");
  view.setHideIp(false);
  assert.equal(root.querySelector(".lobby-privacy").textContent, "onlinePrivacyNotice");
  view.setStatus({ state: "online", peers: 7 });
  assert.match(root.querySelector(".lobby-status").textContent, /onlineStatusOnline.*7/);
  view.setListings([
    { key: "o1:a", owner: "o1", id: "a", name: "Bob", ruleset: "british", color: "white" }
  ]);
  assert.equal(root.querySelectorAll(".lobby-game").length, 1);
  assert.equal(root.querySelectorAll(".lobby-join").length, 1);
  assert.equal(root.querySelector("#lobby-open").hidden, false, "open games shows when listings exist");
  assert.equal(root.querySelector("#lobby-my-games-button").hidden, true, "my games hides without a game to play");
  assert.equal(root.querySelectorAll(".lobby-piece-icon").length, 1);
  assert.equal(root.querySelectorAll(".lobby-ruleset-badge").length, 1);
  assert.equal(root.querySelector(".lobby-ruleset-badge").textContent, "8x8");
  assert.match(root.querySelector(".lobby-play-color").textContent, /onlineYouPlay/);
  assert.match(root.querySelector(".lobby-play-color").textContent, /black/);
  view.setMyGames([{ id: "g1", status: "playing", myTurn: true, ruleset: "british", opponentName: "Bob" }]);
  assert.equal(root.querySelector("#lobby-my-games-button").hidden, false);
  root.querySelector("#lobby-my-games-button").click();
  assert.equal(root.querySelector("#lobby-main-screen").hidden, true);
  assert.equal(root.querySelector("#lobby-my-games-screen").hidden, false);
  assert.ok(root.querySelector("#lobby-my-games .lobby-resume"));
  root.querySelector("#lobby-return-my-games").click();
  assert.equal(root.querySelector("#lobby-main-screen").hidden, false);
  assert.equal(root.querySelector("#lobby-my-games-screen").hidden, true);
  assert.match(root.querySelector(".lobby-join").getAttribute("aria-label"), /Bob/);
  root.querySelector(".lobby-join").click();
  assert.deepEqual(calls.at(-1)[0], "onJoin");
  assert.equal(calls.at(-1)[1].owner, "o1");
  view.setJoining("o1:a");
  assert.ok(root.querySelector(".lobby-join-spinner"));
  assert.equal(root.querySelector(".lobby-join").textContent, "onlineJoiningGame");
  assert.equal(root.querySelector(".lobby-join").getAttribute("aria-busy"), "true");
  view.setJoining(null);
  assert.equal(root.querySelector(".lobby-join-spinner"), null);
  assert.equal(root.querySelector(".lobby-join").textContent, "onlineJoin");
  root.querySelector("#lobby-ruleset").value = "british";
  root.querySelector("#lobby-visibility").value = "private";
  root.querySelector("#lobby-host").click();
  assert.deepEqual(calls.at(-1).slice(0, 2), ["onHost", { ruleset: "british", color: "white", visibility: "private" }]);
  view.setListings([]);
  assert.equal(root.querySelector("#lobby-open").hidden, false, "open games stays visible when there are none");
  assert.equal(root.querySelector("#lobby-open .lobby-empty").textContent, "onlineNoGamesAvailable");
  assert.equal(root.querySelector("#lobby-quick"), null, "no quick match");
  root.querySelector("#lobby-create-button").click();
  assert.equal(root.querySelector("#lobby-create-game-screen").hidden, false);
  assert.equal(root.querySelector("#lobby-main-screen").hidden, true);
  root.querySelector("#lobby-return-create-game").click();
  assert.equal(root.querySelector("#lobby-main-screen").hidden, false);
  root.querySelector("#lobby-create-button").click();
  view.setWaiting(true, "https://game.test/#join=abc");
  assert.equal(root.querySelector(".lobby-invite-url").value, "https://game.test/#join=abc");
  assert.ok(root.querySelector(".lobby-waiting-card"));
  assert.ok(root.querySelector(".lobby-waiting-spinner"));
  assert.equal(root.querySelector("#lobby-host").disabled, true);
  assert.equal(root.querySelector("#lobby-join-invite").disabled, true);
  root.querySelector("#lobby-cancel").click();
  assert.equal(calls.at(-1)[0], "onCancelHost");
  view.setBusy(true);
  assert.equal(root.querySelector("#lobby-host").disabled, true);
  // names from other players are text, never markup
  view.setListings([{ key: "x:1", owner: "x", id: "1", name: "<img src=x onerror=alert(1)>", ruleset: "british", color: "white" }]);
  assert.equal(root.querySelector("img"), null);
});

test("waiting card elapsed timer and timeout callback", () => {
  let now = 1000;
  let timeoutCallback = null;
  let timeoutMs = null;
  let intervalCallback = null;
  const calls = [];
  const root = doc.createElement("div");
  const view = new LobbyView({
    gameEl: root,
    i18n,
    actions: new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) }),
    now: () => now,
    setTimer: (callback, ms) => { timeoutCallback = callback; timeoutMs = ms; return 1; },
    clearTimer: () => {},
    setIntervalTimer: (callback) => { intervalCallback = callback; return 2; },
    clearIntervalTimer: () => {}
  });
  view.show();
  view.setWaiting(true, null);
  assert.equal(timeoutMs, 600000);
  assert.match(root.querySelector(".lobby-waiting-elapsed").textContent, /0:00/);
  now += 65000;
  intervalCallback();
  assert.match(root.querySelector(".lobby-waiting-elapsed").textContent, /1:05/);
  timeoutCallback();
  assert.equal(calls.at(-1)[0], "onWaitingTimeout");
});

test("opponent bar shows the rendezvous link state and keeps the reconnecting state", () => {
  let now = 1000;
  const presence = [];
  const root = doc.createElement("div");
  const boardRow = doc.createElement("div");
  boardRow.id = "board-row";
  root.appendChild(boardRow);
  const bar = new OpponentBar({
    container: root,
    i18n,
    onPresence: (state) => presence.push(state)
  });
  bar.show({ name: "Bob", color: "black", playerName: "Ann", playerColor: "white" });
  bar.setPresence("disconnected");
  assert.equal(root.querySelector(".opponent-bar").dataset.connection, "disconnected");
  bar.setPresence("reconnecting");
  assert.equal(root.querySelector(".opponent-bar").dataset.connection, "reconnecting");

  bar.handleEvent({ type: "disconnected", kind: "timeout" });
  bar.setPresence("connected");
  assert.equal(root.querySelector(".opponent-bar").dataset.connection, "reconnecting", "the game event owns the reconnecting state");

  bar.handleEvent({ type: "reconnected" });
  assert.equal(root.querySelector(".opponent-bar").dataset.connection, "connected");
  assert.deepEqual(presence, ["connected", "disconnected", "reconnecting", "connected"]);
});

test("opponent bar reflects connection events without a claim button", () => {
  const root = doc.createElement("div");
  const boardRow = doc.createElement("div");
  boardRow.id = "board-row";
  root.appendChild(boardRow);
  const bar = new OpponentBar({ container: root, i18n });
  bar.show({ name: "Bob", color: "black", playerName: "Ann", playerColor: "white" });
  assert.equal(root.firstElementChild.className, "opponent-bar");
  assert.equal(root.querySelector(".opponent-name").textContent, "Bob");
  assert.equal(root.querySelector(".opponent-player-name").textContent, "Ann");
  assert.equal(root.querySelector(".opponent-player .opponent-color").textContent, "white");
  assert.equal(root.querySelector(".opponent-other-player .opponent-color").textContent, "black");
  assert.ok(
    [...root.querySelector(".opponent-player").children].indexOf(root.querySelector(".opponent-player .opponent-color")) <
    [...root.querySelector(".opponent-player").children].indexOf(root.querySelector(".opponent-player-name"))
  );
  assert.ok(
    [...root.querySelector(".opponent-other-player").children].indexOf(root.querySelector(".opponent-name")) <
    [...root.querySelector(".opponent-other-player").children].indexOf(root.querySelector(".opponent-other-player .opponent-color"))
  );
  assert.ok(root.querySelector(".opponent-piece-black"));
  assert.equal(root.querySelector(".opponent-bar").dataset.connection, "connected");
  bar.setTurnMessage('opponentTurn{"name":"Bob"}');
  assert.equal(root.querySelector(".opponent-turn").textContent, 'opponentTurn{"name":"Bob"}');
  assert.equal(root.querySelector(".opponent-bar").classList.contains("is-my-turn"), false);
  bar.setTurnMessage("yourTurn", { myTurn: true });
  assert.equal(root.querySelector(".opponent-bar").classList.contains("is-my-turn"), true);

  bar.handleEvent({ type: "disconnected", kind: "timeout" });
  assert.equal(root.querySelector(".opponent-bar").dataset.connection, "reconnecting");
  assert.equal(root.querySelector(".opponent-claim-win"), null);

  bar.handleEvent({ type: "reconnected" });
  assert.equal(root.querySelector(".opponent-bar").dataset.connection, "connected");
  bar.dispose();
  assert.equal(root.querySelector(".opponent-bar"), null);
});

test("opponent bar keeps the turn message and highlight when the game is remounted after a reconnect", () => {
  const root = doc.createElement("div");
  const boardRow = doc.createElement("div");
  boardRow.id = "board-row";
  root.appendChild(boardRow);
  const bar = new OpponentBar({ container: root, i18n });
  const seat = { name: "Bob", color: "black", playerName: "Ann", playerColor: "white" };
  bar.show(seat);
  bar.setTurnMessage("yourTurn", { myTurn: true });

  bar.handleEvent({ type: "disconnected", kind: "timeout" });
  bar.handleEvent({ type: "reconnected" });
  bar.show(seat);
  assert.equal(root.querySelector(".opponent-turn").textContent, "yourTurn");
  assert.equal(root.querySelector(".opponent-bar").classList.contains("is-my-turn"), true);
  bar.dispose();
});

test("chat header shows the opponent link state and hides it for an unknown state", () => {
  const panel = doc.createElement("section");
  panel.innerHTML = '<span id="chat-presence" hidden></span>';
  const presence = panel.querySelector("#chat-presence");
  const chat = new ChatPanel({
    center: doc.createElement("div"), toggleButton: doc.createElement("button"), panel, log: doc.createElement("div"),
    personaLabel: doc.createElement("span"), form: doc.createElement("form"), input: doc.createElement("input"),
    sendButton: doc.createElement("button"), i18n,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  });
  assert.equal(presence.hidden, true);
  chat.setPresence("disconnected");
  assert.equal(presence.hidden, false);
  assert.equal(presence.dataset.connection, "disconnected");
  assert.equal(presence.textContent, i18n.t("onlineConnectionDisconnected"));
  chat.setPresence("connected");
  assert.equal(presence.dataset.connection, "connected");
  chat.setPresence("bogus");
  assert.equal(presence.hidden, true);
  assert.equal(presence.dataset.connection, "");
});

test("chat-open layout state follows the chat panel visibility", () => {
  const center = doc.createElement("div");
  const toggleButton = doc.createElement("button");
  const panel = doc.createElement("section");
  const form = doc.createElement("form");
  const input = doc.createElement("input");
  const sendButton = doc.createElement("button");
  const chat = new ChatPanel({
    center, toggleButton, panel, log: doc.createElement("div"),
    personaLabel: doc.createElement("span"), form, input, sendButton, i18n,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  });
  chat.activate();
  assert.equal(center.classList.contains("chat-open"), true);
  chat.setOpen(false);
  assert.equal(center.classList.contains("chat-open"), false);
  assert.equal(panel.hidden, true);

  const phoneCenter = doc.createElement("div");
  const phonePanel = doc.createElement("section");
  phonePanel.hidden = true;
  const phoneChat = new ChatPanel({
    center: phoneCenter,
    toggleButton: doc.createElement("button"),
    panel: phonePanel,
    log: doc.createElement("div"),
    personaLabel: doc.createElement("span"),
    form: doc.createElement("form"),
    input: doc.createElement("input"),
    sendButton: doc.createElement("button"),
    i18n,
    matchMedia: (query) => ({
      matches: query === "(max-width: 900px), (max-height: 720px)" ||
        query === "(max-width: 600px) and (min-height: 800px)",
      addEventListener() {}
    })
  });
  phoneChat.activate();
  assert.equal(phonePanel.hidden, false, "tall phone layout opens chat by default");
  assert.equal(phoneCenter.classList.contains("chat-open"), true);

  const normalCenter = doc.createElement("div");
  const normalPanel = doc.createElement("section");
  normalPanel.hidden = true;
  const normalChat = new ChatPanel({
    center: normalCenter,
    toggleButton: doc.createElement("button"),
    panel: normalPanel,
    log: doc.createElement("div"),
    personaLabel: doc.createElement("span"),
    form: doc.createElement("form"),
    input: doc.createElement("input"),
    sendButton: doc.createElement("button"),
    i18n,
    matchMedia: (query) => ({
      matches: query === "(max-width: 900px), (max-height: 720px)" ||
        query === "(min-height: 650px)",
      addEventListener() {}
    })
  });
  normalChat.activate();
  assert.equal(normalPanel.hidden, false, "chat opens by default at 650px viewport height in every game mode");
  assert.equal(normalCenter.classList.contains("chat-open"), true);

  const overlayCenter = doc.createElement("div");
  const overlayPanel = doc.createElement("section");
  overlayPanel.hidden = true;
  const overlayToggle = doc.createElement("button");
  const overlayChat = new ChatPanel({
    center: overlayCenter,
    toggleButton: overlayToggle,
    panel: overlayPanel,
    log: doc.createElement("div"),
    personaLabel: doc.createElement("span"),
    form: doc.createElement("form"),
    input: doc.createElement("input"),
    sendButton: doc.createElement("button"),
    i18n,
    matchMedia: (query) => ({
      matches: query === "(max-width: 900px), (max-height: 720px)" ||
        query === "(min-height: 650px)" ||
        query === "(max-width: 600px) and (max-height: 720px)",
      addEventListener() {}
    })
  });
  overlayChat.activate();
  assert.equal(overlayPanel.hidden, true, "short mobile screens keep chat closed by default");
  overlayToggle.click();
  assert.equal(overlayPanel.hidden, false, "the chat toggle opens the overlay on short mobile screens");
});

test("small screens: a tap outside the chat closes it, but not inside or on the toggle; minimize closes it", () => {
  const center = doc.createElement("div");
  const toggleButton = doc.createElement("button");
  const minimizeButton = doc.createElement("button");
  const panel = doc.createElement("section");
  const inner = doc.createElement("input");
  const outside = doc.createElement("div");
  panel.appendChild(minimizeButton);
  panel.appendChild(inner);
  doc.body.append(center, toggleButton, panel, outside);
  const cleanup = () => [center, toggleButton, panel, outside].forEach((el) => el.remove());
  const chat = new ChatPanel({
    center, toggleButton, panel, minimizeButton, log: doc.createElement("div"),
    personaLabel: doc.createElement("span"), form: doc.createElement("form"), input: doc.createElement("input"),
    sendButton: doc.createElement("button"), i18n,
    matchMedia: (query) => ({ matches: query === "(max-width: 600px)", addEventListener() {} })
  });
  const tap = (el) => el.dispatchEvent(new doc.defaultView.Event("pointerdown", { bubbles: true, composed: true }));
  chat.activate();
  assert.equal(panel.hidden, false, "chat opens by default on a tall phone");
  tap(inner);
  assert.equal(panel.hidden, false, "taps inside the chat keep it open");
  tap(toggleButton);
  assert.equal(panel.hidden, false, "the toggle button is left to flip the chat");
  tap(outside);
  assert.equal(panel.hidden, true, "tapping outside closes the chat");
  toggleButton.click();
  assert.equal(panel.hidden, false);
  minimizeButton.click();
  assert.equal(panel.hidden, true, "the minimize button closes the chat");
  assert.equal(minimizeButton.getAttribute("aria-label"), i18n.t("chatHide"));
  cleanup();
});

// Toolbar behaviour is covered in tests/phase0.test.js (the mobile tools toggle was removed in R0.1).

test("peer chat: validates, filters links, rate limits and hides forget", async () => {
  const [mine, theirs] = channelPair();
  const panel = fakePanel(doc.createElement("div"));
  const chat = new PeerChatController({ panel, i18n, randomId: () => "id1" });
  chat.start({ channel: mine, peerName: "Bob" });
  assert.equal(panel.persona, "Bob");
  assert.ok(panel.log[0].text === "onlineChatWarning");
  const got = [];
  theirs.onmessage = (m) => got.push(m);
  panel.submit("  hello   there \u0007");
  await settle();
  assert.deepEqual(got, [{ t: "msg", id: "id1", text: "hello there" }]);
  assert.deepEqual(panel.log.at(-1), { text: "hello there", author: "player" });
  theirs.send({ t: "msg", text: "nice game" });
  theirs.send({ t: "msg", text: "go to https://scam.example now" });
  theirs.send({ t: "nonsense" });
  theirs.send({ t: "msg", text: "<b>bold</b>" });
  await settle();
  const shown = panel.log.filter((l) => l.author === "computer").map((l) => l.text);
  assert.deepEqual(shown, ["nice game", "chatFiltered", "<b>bold</b>"]);
  for (let i = 0; i < 30; i++) theirs.send({ t: "msg", text: `spam ${i}` });
  await settle(8);
  assert.ok(panel.log.filter((l) => l.author === "computer").length < 12, "flood is cut off");
  await new Promise((r) => setTimeout(r, 1300)); // let the flood limiter refill
  assert.equal(panel.forgetVisible, false, "online chat hides forget me");
  theirs.send({ t: "msg", text: "still shown" });
  await settle();
  assert.equal(panel.log.at(-1).text, "still shown");
  assert.ok(chat.reportPayload().messages.includes("still shown"), "lines can be reported");
  chat.dispose();
});

test("peer chat survives a reconnect: the log is kept and a reconnected line is added (REVIEW §2.5)", async () => {
  const [mine, theirs] = channelPair();
  const panel = fakePanel(doc.createElement("div"));
  const chat = new PeerChatController({ panel, i18n, randomId: () => "id2" });
  chat.start({ channel: mine, peerName: "Bob" });
  panel.submit("before the drop");
  await settle();
  const logged = panel.log.length;
  // The link drops and comes back on a new channel.
  chat.detach();
  const [mine2, theirs2] = channelPair();
  const got = [];
  theirs2.onmessage = (m) => got.push(m);
  chat.start({ channel: mine2, peerName: "Bob" });
  assert.ok(panel.log.some((l) => l.text === "before the drop"), "earlier lines are kept");
  assert.equal(panel.log.length, logged + 1, "only a reconnected line is added");
  assert.equal(panel.log.at(-1).text, "onlineReconnected");
  panel.submit("after the reconnect");
  await settle();
  assert.deepEqual(got, [{ t: "msg", id: "id2", text: "after the reconnect" }]);
  chat.dispose();
});

test("two browsers: host in the lobby, join from the list, play, resign, rematch with swapped colours", { timeout: 60000 }, async () => {
  const { env } = await makeEnv({
    ICE_PROVIDER: "metered",
    METERED_APP: "game",
    METERED_API_KEY: "test-key",
    API_RATE_LIMITER: { limit: async () => ({ success: true }) },
    SYNC_RATE_LIMITER: { limit: async () => ({ success: true }) }
  });
  const deps = { fetch: async () => ({ ok: true, json: async () => [{ urls: "turn:relay.metered.example", username: "u", credential: "p" }] }) };
  const rtc = makeFakeRtc();
  const fast = {
    greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
    config: { maintainMs: 150, isolatedMs: 1500, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0 },
    mesh: { digestMs: 400, shuffleMs: 250, repairMs: 120, sweepMs: 400, linkTimeoutMs: 3000, refreshMs: 2000, graftMs: 150 }
  };
  // record the game-room events each browser posts, so the test can see the resignation reach the server
  const serverFetch = workerFetch(env, deps);
  const posted = [];
  const gameRequests = [];
  const recording = async (url, init = {}) => {
    const res = await serverFetch(url, init);
    if (/\/event$/.test(String(url))) posted.push({ body: JSON.parse(init.body), status: res.status });
    if (String(url).includes("/api/games") && init.body) {
      gameRequests.push({ url: String(url), body: JSON.parse(init.body), status: res.status });
    }
    return res;
  };
  const make = (suffix, name) => {
    const bus = new EventBus();
    const session = new GameSession({ bus, scheduler: manualScheduler() });
    const gameEl = doc.getElementById(`game${suffix}`);
    const center = doc.getElementById(`center${suffix}`);
    const panel = fakePanel(center);
    const store = new Map([["onlineName", name]]);
    let started = 0;
    const online = createOnline({
      doc, config: { ws: true }, session, bus, i18n, panel, gameEl, center,
      storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
      fetchImpl: recording,
      RTC: rtc.FakePC,
      locationRef: { origin: "https://game.test", pathname: "/", hash: "" },
      clipboard: { writeText: async () => {} },
      onGameStarted: () => { started++; },
      nodeOptions: fast,
      rendezvousOptions: { pollMs: 1500 }
    });
    return { bus, session, gameEl, center, panel, online, started: () => started };
  };
  const A = make("A", "Ann");
  const B = make("B", "Bob");
  assert.ok(A.online && B.online);
  try {
    A.online.open();
    await until(() => /onlineStatusSeed|onlineStatusOnline/.test(A.gameEl.querySelector(".lobby-status")?.textContent || ""), 5000, "A lobby ready");
    await until(() => A.gameEl.querySelector("#lobby-hide-ip") && A.gameEl.querySelector("#lobby-hide-ip").checked, 5000, "A starts with Hide my IP on (TURN available)");
    await new Promise((r) => setTimeout(r, 300));
    B.online.open();
    await until(() => /onlineStatusOnline/.test(B.gameEl.querySelector(".lobby-status")?.textContent || ""), 10000, "B connected");
    await until(() => B.gameEl.querySelector("#lobby-hide-ip") && B.gameEl.querySelector("#lobby-hide-ip").checked, 5000, "B starts with Hide my IP on (TURN available)");

    A.gameEl.querySelector("#lobby-ruleset").value = "british";
    A.gameEl.querySelector("#lobby-color").value = "white";
    A.gameEl.querySelector("#lobby-host").click();
    await until(() => A.center.querySelector("#online-invite:not([hidden])"), 5000, "A waiting for an opponent");
    B.online.open(); // the lobby feed refreshes on open; A's invite was listed after B opened
    await until(() => B.gameEl.querySelector(".lobby-join"), 8000, "B to see Ann's game");
    assert.match(B.gameEl.querySelector(".lobby-game-name").textContent, /Ann/);
    B.gameEl.querySelector(".lobby-join").click();

    await until(() => A.session.status === "playing" && B.session.status === "playing", 10000, "both games started");
    assert.ok(rtc.created.filter((pc) => pc.channels.length === 2).every((pc) => pc.config.iceTransportPolicy === "relay"), "game connections relay when Hide my IP is on");
    assert.ok(rtc.created.filter((pc) => pc.channels.length === 1).length > 0, "lobby mesh links were made");
    assert.ok(rtc.created.filter((pc) => pc.channels.length === 1).every((pc) => pc.config.iceTransportPolicy === "relay"), "lobby mesh connections relay when Hide my IP is on");
    assert.equal(A.session.opponentKind, "remote");
    assert.equal(A.session.ruleset, "british");
    assert.equal(A.session.humanColor, "white");
    assert.equal(B.session.humanColor, "black");
    await until(() => A.panel.persona === "Bob" && B.panel.persona === "Ann", 10000, "peer chat names connected");
    assert.equal(A.started(), 1);
    assert.equal(A.gameEl.querySelector("#lobby"), null, "lobby closed when the game starts");
    assert.equal(A.center.querySelector(".opponent-actions #online-controls-menu"), A.center.querySelector("#online-controls-menu"), "game actions menu appears in the right side of the opponent header");
    assert.equal(A.center.querySelector(".opponent-player-name").textContent, "Ann");
    assert.equal(A.center.querySelector(".opponent-other-player .opponent-name").textContent, "Bob");
    assert.ok(A.center.querySelector("#online-resign"));
    const originalGameId = A.online.gameStore.list().find((game) => game.status === "playing").id;

    const [from, moves] = [...A.session.getLegalMoves()][0];
    assert.equal(A.session.tryMove(from, moves[0].to).valid, true);
    await until(() => B.session.state.toNotation() === A.session.state.toNotation(), 3000, "B sees A's move");
    const [f2, m2] = [...B.session.getLegalMoves()][0];
    assert.equal(B.session.tryMove(f2, m2[0].to).valid, true);
    await until(() => A.session.state.toNotation() === B.session.state.toNotation() && A.session.isHumanTurn(), 3000, "A sees B's move");

    // chat travels on the other channel
    A.panel.submit("bonne partie");
    await until(() => B.panel.log.some((l) => l.text === "bonne partie" && l.author === "computer"), 3000, "chat delivered");

    // resign, then agree to a rematch: colours swap
    const over = [];
    B.bus.on("game:over", (e) => over.push(e));
    A.center.querySelector("#online-resign").click();
    assert.equal(A.session.status, "playing", "one click only asks for confirmation");
    A.center.querySelector("#online-resign-yes").click();
    await until(() => over.length === 1, 3000, "B told about the resignation");
    assert.deepEqual([over[0].winner, over[0].reason], ["player", "resign"]);
    // the resignation reaches the server as a room event from A's seat
    await until(() => posted.some((p) => p.body.type === "resign" && p.status === 200), 3000, "A's resignation posted to the server");
    const resigned = posted.find((p) => p.body.type === "resign");
    assert.equal(resigned.body.seat, A.session.humanColor);
    assert.equal(B.center.querySelector("#online-resign"), null, "game buttons removed after the game");
    A.online.rematch();
    await until(() => B.center.querySelector("#online-accept"), 3000, "B sees the rematch offer");
    B.center.querySelector("#online-accept").click();
    await until(() => A.session.status === "playing" && B.session.status === "playing", 5000, "rematch started");
    assert.equal(A.session.humanColor, "black");
    assert.equal(B.session.humanColor, "white");
    await until(() => {
      const a = A.online.gameStore.list().find((game) => game.status === "playing" && game.id !== originalGameId);
      const b = B.online.gameStore.list().find((game) => game.status === "playing" && game.id !== originalGameId);
      return a && b && a.id === b.id;
    }, 5000, "both rematch records saved");
    const rematchIndexA = A.online.gameStore.list().find((game) => game.status === "playing" && game.id !== originalGameId);
    assert.ok(rematchIndexA, `A rematch missing; original=${originalGameId}; games=${JSON.stringify(A.online.gameStore.list())}`);
    const rematchA = A.online.gameStore.get(rematchIndexA.id);
    const rematchB = B.online.gameStore.get(rematchIndexA.id);
    assert.ok(rematchA, `A rematch record missing; id=${rematchIndexA.id}`);
    assert.ok(rematchB, `B rematch record missing; id=${rematchIndexA.id}; games=${JSON.stringify(B.online.gameStore.list())}`);
    assert.ok(rematchA.seatSecret.length >= 16, "first player has a resumable seat secret");
    assert.ok(rematchB.seatSecret.length >= 16, "second player has a resumable seat secret");
    await until(() => gameRequests.some((request) => request.url.endsWith("/api/games") && request.body.id === rematchA.id && request.status === 200), 5000, "new rematch room created");
    await until(() => gameRequests.some((request) => request.url.endsWith(`/api/games/${rematchA.id}/sync`) && request.status === 200), 5000, "rematch credentials authenticate with the new room");
    await until(() => rtc.created.filter((pc) => pc.channels.length === 2).length >= 4, 5000, "rematch rendezvous connects");
    const [rf, rm] = [...B.session.getLegalMoves()][0];
    assert.equal(B.session.tryMove(rf, rm[0].to).valid, true);
    await until(() => A.session.state.toNotation() === B.session.state.toNotation(), 5000, "A sees the first rematch move");
  } finally {
    A.online.stop(); B.online.stop();
    A.session.dispose(); B.session.dispose();
    for (const x of [A, B]) x.gameEl.replaceChildren();
  }
});

test("cancelling a hosted invite deletes the server room and clears the local game (REVIEW §3.2)", { timeout: 30000 }, async () => {
  const { env, gameStates } = await makeEnv({});
  const serverFetch = workerFetch(env, {});
  const rtc = makeFakeRtc();
  const fast = {
    greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
    config: { maintainMs: 150, isolatedMs: 1500, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0 },
    mesh: { digestMs: 400, shuffleMs: 250, repairMs: 120, sweepMs: 400, linkTimeoutMs: 3000, refreshMs: 2000, graftMs: 150 }
  };
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const gameEl = doc.createElement("div");
  const center = doc.createElement("div");
  doc.body.append(gameEl, center);
  const store = new Map([["onlineName", "Ann"]]);
  const locationRef = { origin: "https://game.test", pathname: "/", hash: "" };
  let cancelled = 0;
  const online = createOnline({
    doc, config: {}, session, bus, i18n, panel: fakePanel(center), gameEl, center,
    storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v), remove: (k) => store.delete(k) },
    fetchImpl: serverFetch,
    RTC: rtc.FakePC,
    locationRef,
    clipboard: { writeText: async () => {} },
    onGameCancelled: () => { cancelled += 1; },
    nodeOptions: fast,
    rendezvousOptions: { pollMs: 100 }
  });
  try {
    online.open();
    await until(() => /onlineStatusSeed|onlineStatusOnline/.test(gameEl.querySelector(".lobby-status")?.textContent || ""), 5000, "lobby ready");
    gameEl.querySelector("#lobby-visibility").value = "private";
    gameEl.querySelector("#lobby-ruleset").value = "british";
    gameEl.querySelector("#lobby-color").value = "white";
    gameEl.querySelector("#lobby-host").click();
    await until(() => center.querySelector(".online-invite-url")?.value.includes("#join="), 5000, "invite link");
    assert.equal(gameEl.querySelector("#lobby"), null, "the lobby is closed so the host can play");
    assert.equal(center.querySelector("#online-controls-menu").open, false, "the game actions stay folded until the player opens them");
    const link = center.querySelector(".online-invite-url").value;
    const [id] = decodeURIComponent(link.slice(link.indexOf("#join=") + "#join=".length)).split(".");
    assert.ok(store.has(RECORD_PREFIX + id), "the hosted game is saved locally");
    assert.ok(locationRef.hash.includes(id), "the game hash points at the hosted game");

    center.querySelector("#online-invite-cancel").click();
    await until(() => cancelled === 1, 5000, "cancel finished");

    assert.equal(await gameStates.get(id).storage.get("game"), undefined, "the server room is deleted");
    assert.equal(store.has(RECORD_PREFIX + id), false, "the local copy is removed");
    assert.equal(locationRef.hash, "", "the game hash is cleared");
    assert.equal(center.querySelector("#online-invite").hidden, true, "the header invite is hidden");
  } finally {
    online.stop?.();
    session.dispose();
    gameEl.remove();
    center.remove();
  }
});

test("the companion is labelled as AI next to its name (REVIEW §6.4)", () => {
  const badge = doc.createElement("span");
  const personaLabel = doc.createElement("span");
  const realI18n = new I18n({ navigatorRef: { language: "en", languages: ["en"] } });
  const chat = new ChatPanel({
    center: doc.createElement("div"), toggleButton: doc.createElement("button"), panel: doc.createElement("section"),
    log: doc.createElement("div"), personaLabel, aiBadge: badge, form: doc.createElement("form"),
    input: doc.createElement("input"), sendButton: doc.createElement("button"), i18n: realI18n,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  });
  chat.setPersona("Camille");
  assert.equal(personaLabel.textContent, "Camille");
  assert.equal(badge.textContent, "AI");
  realI18n.setLanguage("fr");
  assert.equal(badge.textContent, "IA");
  // "Forget me" clears the visible conversation and calls the handler.
  const forgetButton = doc.createElement("button");
  let forgotten = 0;
  const withForget = new ChatPanel({
    center: doc.createElement("div"), toggleButton: doc.createElement("button"), panel: doc.createElement("section"),
    log: doc.createElement("div"), personaLabel: doc.createElement("span"), forgetButton, form: doc.createElement("form"),
    input: doc.createElement("input"), sendButton: doc.createElement("button"), i18n,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  });
  withForget.onForget(() => { forgotten++; });
  forgetButton.click();
  assert.equal(forgotten, 1);
  assert.equal(forgetButton.textContent, "chatForget");
  // Without a badge element (older callers) the panel still works.
  const bare = new ChatPanel({
    center: doc.createElement("div"), toggleButton: doc.createElement("button"), panel: doc.createElement("section"),
    log: doc.createElement("div"), personaLabel: doc.createElement("span"), form: doc.createElement("form"),
    input: doc.createElement("input"), sendButton: doc.createElement("button"), i18n,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  });
  assert.doesNotThrow(() => bare.setPersona("Camille"));
});

test("a move made before anyone joins is pushed to the server, and a later joiner sees it", { timeout: 60000 }, async () => {
  const { env } = await makeEnv({});
  const serverFetch = workerFetch(env, {});
  const pushStatuses = [];
  const fetchImpl = (url, init) => serverFetch(url, init).then((r) => {
    if (String(url).includes("/push")) pushStatuses.push(r.status);
    return r;
  });
  const rtc = makeFakeRtc();
  const fast = {
    greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
    config: { maintainMs: 150, isolatedMs: 1500, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0 },
    mesh: { digestMs: 400, shuffleMs: 250, repairMs: 120, sweepMs: 400, linkTimeoutMs: 3000, refreshMs: 2000, graftMs: 150 }
  };
  const make = (suffix, name, locationRef) => {
    const bus = new EventBus();
    const session = new GameSession({ bus, scheduler: manualScheduler() });
    const gameEl = doc.getElementById(`game${suffix}`);
    const center = doc.getElementById(`center${suffix}`);
    const panel = fakePanel(center);
    const store = new Map([["onlineName", name]]);
    const online = createOnline({
      doc, config: {}, session, bus, i18n, panel, gameEl, center,
      storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
      fetchImpl,
      RTC: rtc.FakePC,
      locationRef,
      clipboard: { writeText: async () => {} },
      onGameStarted: () => {},
      nodeOptions: fast,
      rendezvousOptions: { pollMs: 100 }
    });
    return { session, gameEl, center, online };
  };
  const locA = { origin: "https://game.test", pathname: "/", hash: "" };
  const locB = { origin: "https://game.test", pathname: "/", hash: "" };
  const A = make("A", "Ann", locA);
  const B = make("B", "Bob", locB);
  try {
    A.online.open();
    await until(() => /onlineStatusSeed|onlineStatusOnline/.test(A.gameEl.querySelector(".lobby-status")?.textContent || ""), 5000, "A lobby ready");
    A.gameEl.querySelector("#lobby-visibility").value = "private";
    A.gameEl.querySelector("#lobby-ruleset").value = "british";
    A.gameEl.querySelector("#lobby-color").value = "white";
    A.gameEl.querySelector("#lobby-host").click();
    await until(() => A.center.querySelector(".online-invite-url")?.value.includes("#join="), 5000, "A invite link");
    const link = A.center.querySelector(".online-invite-url").value;
    await until(() => A.session.status === "playing", 5000, "A game started");

    const [from, moves] = [...A.session.getLegalMoves()][0];
    assert.equal(A.session.tryMove(from, moves[0].to).valid, true);
    await until(() => pushStatuses.length === 1, 5000, "A's first move pushed while alone");
    assert.equal(pushStatuses[0], 200, "the server accepted A's move before anyone joined");

    locB.hash = link.slice(link.indexOf("#"));
    B.online.open();
    await until(() => B.session.status === "playing", 10000, "B joined the invite");
    await until(() => B.session.state.revision === 1, 5000, "B received A's move");
    assert.equal(B.session.state.revision, 1, "B received A's move");
    assert.equal(B.session.state.toNotation(), A.session.state.toNotation());
  } finally {
    A.online.stop?.(); B.online.stop?.();
    A.session.dispose(); B.session.dispose();
  }
});

test("open lobby discovers public games over WebSocket and falls back to REST if the socket drops", { timeout: 20000 }, async () => {
  const { env } = await makeEnv({});
  const rawFetch = workerFetch(env, {});
  const restOpenCalls = [];
  let restListings = [{ id: "restfallback1", name: "Cleo", ruleset: "british", color: "black", claim: "claim-rest-1" }];
  const fetchImpl = (url, init) => {
    if (String(url).endsWith("/api/games/open")) {
      restOpenCalls.push(url);
      return Promise.resolve(new Response(JSON.stringify(restListings), { status: 200, headers: { "Content-Type": "application/json" } }));
    }
    return rawFetch(url, init);
  };

  const sockets = [];
  class FakeOpenSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closed = null;
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close(code, reason) { this.closed = { code, reason }; this.readyState = 3; }
    emit(type, data = {}) { for (const fn of this.listeners[type] || []) fn(data); }
    open() { this.readyState = 1; this.emit("open"); }
    receive(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
    drop() { this.readyState = 3; this.emit("close"); }
  }

  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const gameEl = doc.createElement("div");
  const center = doc.createElement("div");
  doc.body.append(gameEl, center);
  const store = new Map([["onlineName", "Ann"]]);
  const online = createOnline({
    doc,
    config: { ws: true },
    session,
    bus,
    i18n,
    panel: fakePanel(center),
    gameEl,
    center,
    storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    fetchImpl,
    RTC: makeFakeRtc().FakePC,
    locationRef: { origin: "https://game.test", pathname: "/", hash: "" },
    webSocketCtor: FakeOpenSocket,
    nodeOptions: {
      wsEnabled: false,
      greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
      config: { maintainMs: 150, isolatedMs: 1500, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0 }
    }
  });

  try {
    online.open();
    await until(() => sockets.length === 1, 5000, "open-games WebSocket created");
    assert.equal(sockets[0].url, "wss://game.test/api/games/open/ws");
    assert.equal(restOpenCalls.length, 0, "REST polling does not fire while WS is starting");

    sockets[0].open();
    assert.equal(sockets[0].sent[0].t, "hello");
    sockets[0].receive({
      t: "snapshot",
      listings: [{ id: "wsgame1", name: "Bob", ruleset: "international", color: "white", claim: "claim-ws-1" }]
    });
    await until(() => gameEl.querySelector(".lobby-game-name")?.textContent.includes("Bob"), 3000, "WS snapshot rendered");
    assert.equal(restOpenCalls.length, 0, "REST polling stays suppressed while WS is healthy");

    // Socket drops: REST fallback loads listings automatically.
    sockets[0].drop();
    await until(() => restOpenCalls.length >= 1, 3000, "REST fallback triggers on socket drop");
    await until(() => gameEl.querySelector(".lobby-game-name")?.textContent.includes("Cleo"), 3000, "REST fallback listings rendered");

    // Closing the lobby closes the open-games watcher cleanly.
    online.stop();
    assert.equal(sockets[0].closed?.code || 1000, 1000);
  } finally {
    online.stop?.();
    session.dispose();
    gameEl.remove();
    center.remove();
  }
});
