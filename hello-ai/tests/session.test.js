import test from "node:test";
import assert from "node:assert/strict";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { ChatController } from "../public/assets/js/chat/chat-controller.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { GamePresenter } from "../public/assets/js/ui/game-presenter.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

function setup(opts = {}) {
  const bus = new EventBus();
  const scheduler = manualScheduler();
  const storage = createStorage(() => memoryBackend());
  const session = new GameSession({ bus, storage, scheduler, ...opts });
  const events = [];
  ["game:configured", "game:started", "game:move", "game:turn", "game:over"].forEach((type) =>
    bus.on(type, (detail) => events.push({ type, detail }))
  );
  return { bus, scheduler, session, events };
}

test("start emits started + turn and waits for the human", () => {
  const { session, events, scheduler } = setup();
  session.configure({ ruleset: "british", humanColor: "white" });
  session.start();
  assert.deepEqual(events.map((e) => e.type), ["game:configured", "game:started", "game:turn"]);
  assert.equal(events.at(-1).detail.turn, "player");
  assert.equal(scheduler.pending, 0);
});

test("playing black: the computer opens after a scheduled delay", () => {
  const { session, events, scheduler } = setup();
  session.configure({ ruleset: "british", humanColor: "black", difficulty: "hard" });
  session.start();
  assert.equal(scheduler.pending, 1);
  scheduler.runNext();
  const move = events.find((e) => e.type === "game:move").detail;
  assert.equal(move.by, "computer");
  assert.equal(move.color, "white");
  assert.equal(session.isHumanTurn(), true);
});

test("human move + computer reply; snapshot exposes chat-ready context", () => {
  const { session, scheduler } = setup();
  session.configure({ ruleset: "british", humanColor: "white" });
  session.start();
  const [from, moves] = [...session.getLegalMoves()][0];
  const result = session.tryMove(from, moves[0].to);
  assert.equal(result.valid, true);
  assert.equal(session.tryMove(from, moves[0].to).valid, false, "not the human's turn any more");
  scheduler.runNext();
  const snapshot = session.snapshot();
  assert.equal(snapshot.turn, "player");
  assert.equal(snapshot.history.length, 2);
  assert.equal(snapshot.history[0].by, "player");
  assert.equal(snapshot.material.player.men, 12);
  assert.match(snapshot.notation, /^w /);
});

test("a frozen game accepts no moves from either side until reconfigured", () => {
  const { session, events, scheduler } = setup();
  const frozen = [];
  session.bus.on("game:frozen", (detail) => frozen.push(detail));
  session.configure({ ruleset: "british", humanColor: "white" });
  session.start();
  assert.equal(session.freeze("conflict"), true);
  assert.equal(session.freeze("conflict"), false, "already frozen");
  assert.deepEqual(frozen, [{ reason: "conflict" }]);
  assert.equal(session.isHumanTurn(), false);
  const [from, moves] = [...session.getLegalMoves()][0];
  assert.equal(session.tryMove(from, moves[0].to).valid, false);
  assert.equal(session.applyOpponentMove(from, moves[0].to).valid, false);
  assert.equal(session.state.turn, "white", "no move was applied");
  session.restore({ ruleset: "british", humanColor: "white", log: [] });
  assert.equal(session.frozen, null);
  assert.equal(session.isHumanTurn(), true);
  assert.equal(scheduler.pending, 0);
  assert.ok(events.every((e) => e.type !== "game:move"));
});

test("rulesets and colours cannot change mid-game", () => {
  const { session } = setup();
  session.configure({ ruleset: "british" });
  session.start();
  assert.throws(() => session.configure({ ruleset: "international" }), /during a game/);
  assert.throws(() => session.configure({ humanColor: "black" }), /during a game/);
  session.configure({ difficulty: "hard" });
});

test("replaceOpponent swaps the transport without resetting the resumed position", () => {
  const { session, events } = setup();
  const calls = { oldDisposed: 0, attached: 0, started: 0 };
  const oldOpponent = {
    kind: "remote", attach() {}, onGameStart() {}, onTurnStart() {},
    onLocalMove() {}, dispose() { calls.oldDisposed++; }
  };
  const nextOpponent = {
    kind: "remote",
    attach(value) { assert.equal(value, session); calls.attached++; },
    onGameStart() { calls.started++; },
    onTurnStart() {},
    onLocalMove() {},
    dispose() {}
  };
  session.configure({ ruleset: "british", opponent: oldOpponent });
  session.start();
  const [from, moves] = [...session.getLegalMoves()][0];
  session.tryMove(from, moves[0].to);
  const before = session.snapshot();
  events.length = 0;

  assert.equal(session.replaceOpponent(nextOpponent), true);
  assert.equal(session.opponent, nextOpponent);
  assert.equal(session.snapshot().notation, before.notation);
  assert.equal(session.snapshot().rev, before.rev);
  assert.deepEqual(calls, { oldDisposed: 1, attached: 1, started: 1 });
  assert.deepEqual(events.map((event) => event.type), ["game:configured"]);
});

test("random full games always finish without errors (both rulesets)", () => {
  for (const ruleset of ["british", "international"]) {
    for (let game = 0; game < 6; game++) {
      const { session, scheduler, events } = setup();
      session.configure({ ruleset, humanColor: game % 2 ? "black" : "white", difficulty: "easy" });
      session.start();
      let plies = 0;
      while (session.status === "playing" && plies++ < 600) {
        if (session.isHumanTurn()) {
          const all = [...session.getLegalMoves()].flatMap(([from, list]) => list.map((m) => ({ from, to: m.to })));
          const pick = all[Math.floor(Math.random() * all.length)];
          assert.equal(session.tryMove(pick.from, pick.to).valid, true);
        } else {
          assert.equal(scheduler.runNext(), true);
        }
      }
      const over = events.find((e) => e.type === "game:over");
      if (over) assert.ok(["player", "computer"].includes(over.detail.winner));
      session.dispose();
    }
  }
});

test("a won game emits game:over exactly once and stops the clock", () => {
  const { session, events, scheduler } = setup();
  session.configure({ ruleset: "british" });
  session.start();
  // Force a nearly finished position through the public state object.
  session.state.squares.fill(null);
  session.state.squares[5 * 8 + 2] = { color: "white", king: false };
  session.state.squares[4 * 8 + 3] = { color: "black", king: false };
  session.state.revision += 1;
  const moves = session.getLegalMoves();
  const from = 5 * 8 + 2;
  assert.ok(moves.has(from));
  session.tryMove(from, moves.get(from)[0].to);
  assert.equal(events.filter((e) => e.type === "game:over").length, 1);
  assert.equal(events.find((e) => e.type === "game:over").detail.winner, "player");
  assert.equal(session.status, "over");
  assert.equal(scheduler.pending, 0);
});

test("checkpoint runs synchronously after state update and before opponent.onLocalMove and bus.emit", () => {
  const order = [];
  const bus = new EventBus();
  const session = new GameSession({
    bus,
    storage: createStorage(() => memoryBackend()),
    scheduler: manualScheduler(),
    checkpoint(entry) {
      order.push(`checkpoint:${entry.rev}:${session.state.revision}:${entry.snapshot.log.length}`);
    }
  });
  session.configure({
    ruleset: "british",
    opponent: {
      kind: "remote",
      attach() {},
      onGameStart() {},
      onTurnStart() {},
      onLocalMove({ from, to }) {
        order.push(`onLocalMove:${from}->${to}`);
      },
      dispose() {}
    }
  });
  session.start();
  bus.on("game:move", (e) => order.push(`bus:move:${e.revision}`));
  bus.on("game:turn", (e) => order.push(`bus:turn:${e.revision}`));

  const [from, moves] = [...session.getLegalMoves()][0];
  const to = moves[0].to;
  assert.equal(session.tryMove(from, to, "mac-1").valid, true);
  assert.deepEqual(order, [
    "checkpoint:1:1:1",
    `onLocalMove:${from}->${to}`,
    "bus:move:1",
    "bus:turn:1"
  ]);

  // Opponent move also triggers checkpoint before bus.emit and records MAC in snapshot.
  order.length = 0;
  const [oFrom, oMoves] = [...session.getLegalMoves()][0];
  const oTo = oMoves[0].to;
  assert.equal(session.applyOpponentMove(oFrom, oTo, "mac-2").valid, true);
  assert.deepEqual(order, ["checkpoint:2:2:2", "bus:move:2", "bus:turn:2"]);

  const snap = session.snapshot();
  assert.equal(snap.rev, 2);
  assert.deepEqual(snap.log, [[from, to], [oFrom, oTo]]);
  assert.deepEqual(snap.macs, ["mac-1", "mac-2"]);
  session.dispose();
});

test("restore() on any prefix of a random game matches playing it and emits resumed events silently", () => {
  const passiveOpponent = () => ({
    kind: "computer",
    attach() {},
    onGameStart() {},
    onTurnStart() {},
    onLocalMove() {},
    dispose() {}
  });

  for (const ruleset of ["british", "international"]) {
    const humanColor = ruleset === "british" ? "white" : "black";
    const source = setup({ ruleset });
    source.session.configure({ ruleset, humanColor, opponent: passiveOpponent() });
    source.session.start();

    const prefixes = [];
    for (let ply = 0; ply < 30 && source.session.status === "playing"; ply++) {
      const all = [...source.session.getLegalMoves()].flatMap(([from, list]) =>
        list.map((m) => ({ from, to: m.to }))
      );
      const pick = all[(ply * 7 + 3) % all.length];
      const mac = `m${ply + 1}`;
      const res = source.session.isHumanTurn()
        ? source.session.tryMove(pick.from, pick.to, mac)
        : source.session.applyOpponentMove(pick.from, pick.to, mac);
      assert.equal(res.valid, true);
      prefixes.push({
        notation: source.session.state.toNotation(),
        captured: { ...source.session.captured },
        turnsPlayed: source.session.turnsPlayed,
        snapshot: source.session.snapshot()
      });
    }

    for (const expected of prefixes) {
      let checkpointCalled = 0;
      const resumed = setup({ checkpoint: () => { checkpointCalled += 1; } });
      resumed.session.restore({
        ruleset,
        humanColor,
        log: expected.snapshot.log,
        macs: expected.snapshot.macs,
        opponent: passiveOpponent()
      });

      assert.equal(checkpointCalled, 0, "restore must not trigger checkpoint");
      assert.equal(resumed.session.state.toNotation(), expected.notation);
      assert.deepEqual(resumed.session.captured, expected.captured);
      assert.equal(resumed.session.turnsPlayed, expected.turnsPlayed);
      assert.deepEqual(resumed.session.snapshot().log, expected.snapshot.log);
      assert.deepEqual(resumed.session.snapshot().macs, expected.snapshot.macs);
      assert.equal(resumed.session.snapshot().rev, expected.snapshot.rev);

      assert.deepEqual(resumed.events.map((e) => e.type), ["game:started", "game:turn"]);
      assert.equal(resumed.events[0].detail.resumed, true);
      assert.equal(resumed.events[1].detail.revision, expected.snapshot.rev);
      assert.equal(resumed.events[1].detail.continuing, expected.snapshot.turnsPlayed < expected.snapshot.rev && resumed.session.state.continuationSquare != null);
      resumed.session.dispose();
    }
    source.session.dispose();
  }
});

test("ChatController and GamePresenter do not treat resumed game:started as a new game", () => {
  const bus = new EventBus();
  const storage = createStorage(() => memoryBackend());
  const session = new GameSession({ bus, storage, scheduler: manualScheduler() });

  let botStarts = 0;
  let botCreates = 0;
  let panelClears = 0;
  let panelActivations = 0;
  const chat = new ChatController({
    bus,
    panel: {
      clear() { panelClears += 1; },
      activate() { panelActivations += 1; },
      setPending() {},
      setPersona() {},
      addMessage() {},
      addDivider() {},
      showThinking() {},
      focusIfOpen() {},
      onSubmit() {},
      onForget() {}
    },
    i18n: { language: "en", onChange() {}, t: (k) => k },
    contextBuilder: { build: () => ({}) },
    createBot: () => {
      botCreates += 1;
      return {
        name: "Lucas",
        recentTranscript: () => [],
        start() { botStarts += 1; return false; },
        destroy() {},
        startPlayerTurnTimer() {}
      };
    }
  });

  const gridBuilds = [];
  const boardView = {
    squares: Array(64),
    buildGrid(ruleset) {
      gridBuilds.push(ruleset);
      this.squares = Array(ruleset === "international" ? 100 : 64);
    },
    setOrientation() {},
    render() {},
    setInteractive() {}
  };
  const presenter = new GamePresenter({
    bus,
    session,
    boardView,
    i18n: { onChange() {}, t: (k) => k },
    sound: { play() {} },
    scores: { getByPersona: () => ({}) },
    messagesEl: { textContent: "" },
    gameEl: { ownerDocument: { getElementById: () => null } },
    onExit() {}
  });

  session.configure({ ruleset: "british", humanColor: "white" });
  session.start();
  assert.equal(botCreates, 1);
  assert.equal(botStarts, 1);
  assert.equal(panelClears, 1);
  assert.equal(panelActivations, 1);

  presenter.setGameOverNotice("keep-me");
  gridBuilds.length = 0;
  session.restore({
    ruleset: "international",
    humanColor: "black",
    log: [[61, 50]]
  });

  assert.equal(botCreates, 1, "resumed must not recreate the companion bot");
  assert.equal(botStarts, 1, "resumed must not trigger a new-game greeting");
  assert.equal(panelClears, 1, "resumed must not clear the chat panel");
  assert.equal(panelActivations, 2, "resumed games must reveal the existing chat panel");
  assert.equal(presenter.overState.notice, "keep-me", "resumed must not reset presenter game-over notice");
  assert.deepEqual(gridBuilds, ["international"], "board grid rebuilds when resumed ruleset board size differs");

  chat.dispose();
  presenter.dispose();
  session.dispose();
});

test("resumed remote games reveal chat while waiting for the peer connection", () => {
  const bus = new EventBus();
  let panelActivations = 0;
  let botCreates = 0;
  const chat = new ChatController({
    bus,
    panel: {
      activate() { panelActivations += 1; },
      onSubmit() {},
      onForget() {}
    },
    i18n: { language: "en", onChange() {} },
    contextBuilder: { build: () => ({}) },
    isActive: () => false,
    createBot: () => { botCreates += 1; }
  });

  bus.emit("game:started", { resumed: true });

  assert.equal(panelActivations, 1);
  assert.equal(botCreates, 0, "remote resume must not start a companion bot");
  chat.dispose();
});

test("resumed computer games restore the matching transcript without a greeting", () => {
  const bus = new EventBus();
  const shown = [];
  let botStarts = 0;
  const chat = new ChatController({
    bus,
    panel: {
      activate() {},
      clear() { shown.length = 0; },
      setPersona(name) { shown.push(name); },
      setPending() {},
      addMessage(text) { shown.push(text); },
      addDivider() { shown.push("divider"); },
      showThinking() {},
      onSubmit() {},
      onForget() {}
    },
    i18n: { language: "en", onChange() {} },
    contextBuilder: { build: () => ({}) },
    createBot: () => ({
      name: "Lucas",
      recentTranscript: () => [{ role: "user", content: "Remember our last game?" }],
      start() { botStarts += 1; return true; },
      destroy() {}
    })
  });

  chat.setResumePersona("Lucas");
  bus.emit("game:started", { resumed: true });

  assert.deepEqual(shown, ["Lucas", "Remember our last game?"]);
  assert.equal(botStarts, 0);
  chat.dispose();
});

test("forgetPlayer wipes the companion's memory and clears the visible conversation (REVIEW §6.4)", () => {
  const bus = new EventBus();
  let forgets = 0;
  let clears = 0;
  const bot = {
    name: "Lucas",
    recentTranscript: () => [],
    start() { return false; },
    destroy() {},
    startPlayerTurnTimer() {},
    forgetPlayer() { forgets += 1; }
  };
  const chat = new ChatController({
    bus,
    panel: {
      clear() { clears += 1; }, activate() {}, setPending() {}, setPersona() {}, addMessage() {}, addDivider() {},
      showThinking() {}, focusIfOpen() {}, onSubmit() {}, onForget() {}
    },
    i18n: { language: "en", onChange() {}, t: (k) => k },
    contextBuilder: { build: () => ({}) },
    createBot: () => bot,
    isActive: () => false
  });
  chat.forgetPlayer(); // no bot yet: must not throw
  assert.equal(forgets, 0);
  chat.bot = bot;
  const clearsBefore = clears;
  chat.forgetPlayer();
  assert.equal(forgets, 1);
  assert.equal(clears, clearsBefore + 1);
});
