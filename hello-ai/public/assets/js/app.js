import { EventBus } from "./services/event-bus.js";
import { createGameStore } from "./services/game-store.js";
import { clearGameHash, parseHash, setGameHash } from "./services/game-url.js";
import { createStorage } from "./services/storage.js";
import { I18n } from "./services/i18n.js";
import { SoundService } from "./services/sound.js";
import { ScoreBoard } from "./services/scores.js";
import { GameSession } from "./app/game-session.js";
import { isReplayable } from "./app/resume.js";
import { createChatContextBuilder } from "./app/chat-context.js";
import { BoardView } from "./ui/board-view.js";
import { GamePresenter } from "./ui/game-presenter.js";
import { LastMoveView } from "./ui/last-move-view.js";
import { GameTools } from "./ui/game-tools.js";
import { Toolbar } from "./ui/toolbar.js";
import { Menu } from "./ui/menu.js";
import { ChatPanel } from "./ui/chat-panel.js";
import { ChatController } from "./chat/chat-controller.js";
import { CompanionBot } from "./chat/bot/companion-bot.js";
import { getMostRecentConversationPersona } from "./chat/bot/conversation-store.js";
import { PERSONAS } from "./chat/bot/personas.js";
import { PlayerMemory } from "./chat/bot/player-memory.js";
import { createOnline } from "./online.js";

/**
 * Composition root: the only place that knows about every module.
 * All dependencies are explicit (and overridable for tests); nothing is global.
 */
export function createApp({
  config,
  doc = globalThis.document,
  storage = createStorage(),
  scheduler,
  rng,
  createAudio,
  reload = () => globalThis.location.reload(),
  locationRef = globalThis.location,
  historyRef = doc && doc.defaultView && locationRef === doc.defaultView.location ? doc.defaultView.history : null,
  createOnlineImpl = createOnline
} = {}) {
  const byId = (id) => doc.getElementById(id);
  // Restart: a computer game is abandoned in place (no reload); idle or online sessions still reload.
  const restart = () => {
    clearGameHash({ locationRef, historyRef });
    if (session.status !== "idle" && session.opponentKind === "computer") {
      computerGameId = null;
      session.stop();
      menu.clearMenu();
      menu.createMenu();
      return;
    }
    reload();
  };

  const bus = new EventBus();
  const i18n = new I18n({ storage });
  i18n.applyToDocument(doc);
  i18n.onChange(() => i18n.applyToDocument(doc));

  const sound = new SoundService({ storage, createAudio });
  const scores = new ScoreBoard(storage);
  const gameStore = createGameStore({ storage });
  let online = null;
  let computerGameId = null;
  const newComputerGameId = () => {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  };
  const session = new GameSession({
    bus,
    storage,
    scheduler,
    rng,
    checkpoint: (entry) => {
      if (session.opponentKind === "computer" && computerGameId) {
        const snapshot = entry.snapshot;
        const record = gameStore.get(computerGameId);
        if (record) {
          gameStore.save({
            ...record,
            difficulty: snapshot.difficulty,
            log: snapshot.log,
            macs: snapshot.macs,
            rev: snapshot.rev,
            notation: snapshot.notation,
            outbox: [],
            status: snapshot.status === "over" ? "over" : "playing"
          }, { myTurn: snapshot.status === "playing" && snapshot.turnColor === snapshot.humanColor });
        }
        return;
      }
      if (online && online.onCheckpoint) online.onCheckpoint(entry);
    }
  });
  bus.on("game:started", ({ snapshot, resumed = false }) => {
    if (!snapshot || snapshot.opponentKind !== "computer") {
      computerGameId = null;
      return;
    }
    if (resumed && computerGameId) {
      // The record already exists; re-saving it here would reset the persona name and the result.
      setGameHash(computerGameId, { locationRef, historyRef });
      return;
    }
    // A new game always gets its own record, so it cannot overwrite the previous one.
    computerGameId = newComputerGameId();
    gameStore.save({
      id: computerGameId,
      opponentKind: "computer",
      difficulty: snapshot.difficulty,
      mode: "live",
      ruleset: snapshot.ruleset,
      myColor: snapshot.humanColor,
      myName: "Player",
      opponentName: "Computer",
      seatSecret: "",
      log: snapshot.log,
      macs: snapshot.macs,
      rev: snapshot.rev,
      notation: snapshot.notation,
      outbox: [],
      serverRev: snapshot.rev,
      status: snapshot.status === "over" ? "over" : "playing",
      result: null
    }, { myTurn: snapshot.status === "playing" && snapshot.turnColor === snapshot.humanColor });
    setGameHash(computerGameId, { locationRef, historyRef });
  });
  bus.on("game:over", (result) => {
    if (result.resumed) return; // re-opening a finished game changes nothing
    if (session.opponentKind === "computer" && computerGameId) gameStore.markOver(computerGameId, result);
  });
  let chat = null;
  let menu = null;

  /**
   * Restore a saved computer game. A corrupt or tampered record is discarded and
   * reported, and the menu stays available (REVIEW §3.1), instead of leaving a blank screen.
   */
  const restoreComputerGame = (record) => {
    if (!isReplayable(record)) {
      gameStore.remove(record.id);
      if (computerGameId === record.id) computerGameId = null;
      clearGameHash({ locationRef, historyRef });
      const messages = byId("messages");
      if (messages) messages.textContent = i18n.t("savedGameUnreadable");
      return false;
    }
    computerGameId = record.id;
    chat.setResumePersona(record.persona || getMostRecentConversationPersona(storage, PERSONAS));
    session.restore({
      ruleset: record.ruleset,
      humanColor: record.myColor,
      difficulty: record.difficulty,
      log: record.log,
      macs: record.macs
    });
    menu.isOpen = false;
    menu.hiddenMenu();
    return true;
  };

  // --- board ---
  const gameEl = byId("game");
  const boardView = new BoardView({
    root: gameEl,
    getMovesFrom: (square) => session.getMovesFrom(square),
    onMove: (from, to) => {
      const result = session.tryMove(from, to);
      if (!result.valid) presenter.refreshTurn();
    },
    labels: {
      piece: ({ color, king, square }) =>
        i18n.t("pieceLabel", { color: i18n.t(color), kind: i18n.t(king ? "kingPiece" : "manPiece"), square }),
      target: (square) => i18n.t("moveTargetLabel", { square })
    }
  });
  const presenter = new GamePresenter({
    bus,
    session,
    boardView,
    i18n,
    sound,
    scores,
    getPersona: () => chat?.persona,
    messagesEl: byId("messages"),
    gameEl,
    onExit: restart,
    onRematch: () => (online && online.active ? online.rematch() : menu?.rematch())
  });
  presenter.init();
  new LastMoveView({ bus, i18n, doc });
  new GameTools({
    bus,
    session,
    boardView,
    i18n,
    root: byId("game-tools"),
    undoButton: byId("undo-move"),
    hintButton: byId("hint-move")
  });
  new Toolbar({
    soundButton: byId("sound-toggle"),
    fullscreenButton: byId("fullscreen-toggle"),
    sound,
    i18n,
    doc,
    messagesEl: byId("messages")
  });
  bus.on("game:over", ({ winner, resumed }) => {
    if (resumed) return; // a restored finished game must not score again
    if (session.opponentKind !== "computer") return; // online results are not verified
    scores.increment(winner);
    scores.incrementForPersona(winner, chat.persona);
  });

  // --- chat ---
  const memory = new PlayerMemory({ storage });
  const contextBuilder = createChatContextBuilder({ session, memory, i18n });
  const panel = new ChatPanel({
    center: byId("center"),
    toggleButton: byId("chat-toggle"),
    panel: byId("computer-chat"),
    log: byId("chat-log"),
    personaLabel: byId("chat-persona"),
    aiBadge: byId("chat-ai-badge"),
    minimizeButton: byId("chat-minimize"),
    chips: byId("chat-chips"),
    form: byId("chat-form"),
    input: byId("chat-input"),
    sendButton: byId("chat-send"),
    i18n
  });
  chat = new ChatController({
    bus,
    panel,
    i18n,
    aiNotice: Boolean(config && config.llmEndpoint),
    contextBuilder,
    isActive: () => session.opponentKind === "computer",
    createBot: (options) =>
      new CompanionBot({
        ...options,
        memory,
        llm: config && config.llmEndpoint ? {
          endpoint: config.llmEndpoint,
          getAuthHeaders: async () => {
            const token = await online?.ensureChatSession?.();
            return token ? { Authorization: `Bearer ${token}` } : {};
          }
        } : null
      })
  });
  bus.on("game:started", ({ snapshot, resumed = false }) => {
    if (resumed || !snapshot || snapshot.opponentKind !== "computer" || !computerGameId || !chat.persona) return;
    const record = gameStore.get(computerGameId);
    if (!record) return;
    gameStore.save({
      ...record,
      persona: chat.persona.firstName,
      opponentName: chat.persona.firstName
    });
  });

  // --- online ---
  online = config && config.online
    ? createOnlineImpl({
        doc, config, session, bus, i18n, panel, gameEl, center: byId("center"), storage, presenter,
        locationRef, historyRef, gameStore,
        onGameStarted: () => { menu.clearMenu(); menu.isOpen = false; menu.hiddenMenu(); },
        onGameCancelled: restart
      })
    : null;

  // --- menu ---
  menu = new Menu({
    gameEl,
    session,
    i18n,
    sound,
    scores,
    presenter,
    getPersona: () => chat.persona,
    setNextPersona: (persona) => chat.setNextPersona(persona),
    getPersonaChoice: () => chat.personaChoice,
    setPersonaChoice: (choice) => chat.setPersonaChoice(choice),
    getComputerGames: () => gameStore.list()
      .filter((entry) => entry.opponentKind === "computer" && entry.status === "playing")
      .map((entry) => gameStore.get(entry.id))
      .filter(Boolean),
    onResumeComputerGame: (id) => {
      const record = gameStore.get(id);
      if (record && restoreComputerGame(record)) menu.clearMenu();
    },
    onRemoveComputerGame: (id) => {
      gameStore.remove(id);
      menu.showComputerGames();
    },
    onRestart: restart,
    onOnline: online ? () => { menu.clearMenu(); online.open({ onBack: () => menu.createMenu() }); } : undefined,
    hasContinue: () => {
      const record = gameStore && gameStore.getLastGame();
      return Boolean(record && (record.opponentKind === "computer" || online));
    },
    onContinue: () => {
      const record = gameStore && gameStore.getLastGame();
      if (!record) return;
      if (record.opponentKind === "computer") {
        // Restore first: on failure the menu stays open and the record is discarded.
        if (restoreComputerGame(record)) menu.clearMenu();
      } else {
        menu.clearMenu();
        if (online) online.resume(record.id, { secret: record.seatSecret });
      }
    },
    doc
  });
  menu.createMenu();

  // Startup URL hash routing: invite links open the lobby; game links resume active games.
  const initialRoute = locationRef ? parseHash(locationRef.hash) : null;
  if (initialRoute && initialRoute.kind === "join" && online) {
    menu.clearMenu();
    online.open({ onBack: () => menu.createMenu() });
  } else if (initialRoute && initialRoute.kind === "game") {
    const savedGame = gameStore.get(initialRoute.id);
    if (savedGame && savedGame.opponentKind === "computer") {
      if (restoreComputerGame(savedGame)) menu.clearMenu();
    } else if (online) {
      Promise.resolve(online.resume(initialRoute.id, { secret: initialRoute.secret })).catch(() => {});
    }
  }

  const versionEl = byId("app-version");
  if (versionEl && config) versionEl.textContent = `v${config.version}`;

  return { bus, session, i18n, chat, menu, online, presenter, memory, scores, dispose() { chat.dispose(); session.dispose(); presenter.dispose(); } };
}
