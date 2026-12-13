import { PERSONAS, pickRandomPersona } from "./bot/personas.js";

/**
 * Glue between the game and the companion bot.
 *
 *  game events  ──►  bot.onGameEvent / updateBoardState / timers
 *  panel input  ──►  bot.receivePlayerMessage
 *  bot messages ──►  panel
 *
 * The bot receives game knowledge only through `getContext` (a ChatContext
 * snapshot, see app/chat-context.js) and through the typed events below.
 */
export class ChatController {
  constructor({ bus, panel, i18n, createBot, contextBuilder, selectPersona = pickRandomPersona, isActive = () => true, aiNotice = false }) {
    this.panel = panel;
    this.aiNotice = aiNotice;
    this.i18n = i18n;
    this.createBot = createBot;
    this.contextBuilder = contextBuilder;
    this.selectPersona = selectPersona;
    this.isActive = isActive;
    this.persona = null;
    this.nextPersona = null;
    this.resumePersona = null;
    this.personaChoice = "random";
    this.bot = null;
    this.generation = 0;
    this.pending = false;
    this.turnAccumulator = null;

    bus.on("game:started", (event) => {
      if (event?.resumed) {
        this.panel.activate();
        if (this.isActive() && this.resumePersona) this.#restore();
        return;
      }
      if (this.isActive()) this.start();
    });
    bus.on("game:move", (move) => this.#onMove(move));
    bus.on("game:stopped", () => this.reset());
    bus.on("game:turn", (turn) => this.#onTurn(turn));
    bus.on("game:over", (over) => {
      // No win/lose commentary for a draw (winner null) or for a finished game that is only re-opened.
      if (this.bot && this.isActive() && over.winner && !over.resumed) {
        this.bot.onGameEvent(over.winner === "player" ? "botLose" : "botWin", true);
      }
    });
    i18n.onChange((language) => {
      if (this.bot) this.bot.setLanguage(language);
    });
    panel.onSubmit((text) => this.#send(text));
    panel.onForget(() => this.forgetPlayer());
  }

  start() {
    if (this.bot) this.bot.destroy();
    this.generation++;
    const generation = this.generation;
    this.turnAccumulator = null;
    this.panel.clear();
    this.panel.activate();
    if (this.aiNotice) this.panel.addMessage(this.i18n.t("chatAiNotice"), "system");
    this.#setPending(true);

    this.persona = this.nextPersona || (this.personaChoice === "random"
      ? this.selectPersona()
      : PERSONAS.find((persona) => persona.firstName === this.personaChoice) || this.selectPersona());
    this.nextPersona = null;
    this.resumePersona = null;
    this.#createBot(generation);
    this.panel.setPersona(this.bot.name);
    this.#renderTranscript(true);
    if (!this.bot.start()) this.#setPending(false);
  }

  #restore() {
    const persona = this.resumePersona;
    this.resumePersona = null;
    if (this.bot && this.persona?.firstName === persona.firstName) return;
    if (this.bot) this.bot.destroy();

    this.generation++;
    const generation = this.generation;
    this.turnAccumulator = null;
    this.panel.clear();
    this.persona = persona;
    this.#createBot(generation);
    this.panel.setPersona(this.bot.name);
    this.#renderTranscript(false);
    this.#setPending(false);
  }

  #createBot(generation) {
    this.bot = this.createBot({
      name: this.persona.firstName,
      persona: this.persona,
      language: this.i18n.language,
      onTypingChange: (typing) => {
        if (generation === this.generation) this.panel.showThinking(typing);
      },
      onMessage: (message) => this.#onBotMessage(message, generation),
      getContext: () => this.contextBuilder.build()
    });
  }

  #renderTranscript(addNewGameDivider) {
    const previousMessages = this.bot.recentTranscript(8);
    for (const message of previousMessages) {
      this.panel.addMessage(message.content, message.role === "user" ? "player" : "computer");
    }
    if (addNewGameDivider && previousMessages.length) this.panel.addDivider();
  }

  dispose() {
    this.generation++;
    if (this.bot) this.bot.destroy();
    this.bot = null;
  }

  /** The game was abandoned: drop the companion and hide the conversation. */
  reset() {
    this.dispose();
    this.persona = null;
    this.nextPersona = null;
    this.resumePersona = null;
    this.turnAccumulator = null;
    this.#setPending(false);
    this.panel.clear();
    this.panel.deactivate();
  }

  /** Erase what the companion remembers about the player, and clear the visible conversation (REVIEW §6.4). */
  forgetPlayer() {
    if (this.bot) this.bot.forgetPlayer();
    this.panel.clear();
  }

  setNextPersona(persona) {
    this.nextPersona = persona || null;
  }

  setResumePersona(name) {
    this.resumePersona = PERSONAS.find((persona) => persona.firstName === name) || null;
  }

  setPersonaChoice(choice) {
    this.personaChoice = choice === "random" || PERSONAS.some((persona) => persona.firstName === choice)
      ? choice
      : "random";
  }

  #setPending(pending) {
    this.pending = pending;
    this.panel.setPending(pending);
  }

  #onBotMessage(message, generation) {
    if (generation !== this.generation) return;
    this.panel.showThinking(false);
    const text = typeof message === "string" ? message : message.text;
    if (typeof text !== "string") throw new TypeError("Bot messages must contain text");
    this.panel.addMessage(text, "computer");
    this.#setPending(false);
    this.panel.focusIfOpen();
  }

  #send(text) {
    if (!this.bot || this.pending) return;
    const element = this.panel.addMessage(text, "player");
    this.panel.clearInput();
    this.#setPending(true);
    try {
      this.bot.receivePlayerMessage(text);
    } catch (error) {
      this.#setPending(false);
      this.panel.restoreInput(text);
      element.remove();
      throw error;
    }
  }

  #onMove(move) {
    if (!this.bot || !this.isActive()) return;
    this.bot.updateBoardState(move.totals.computer, move.totals.player);
    if (move.by === "player") this.bot.resetIdleTimer();

    // A "turn" can contain several capture steps: comment once, when it ends.
    if (!this.turnAccumulator || this.turnAccumulator.by !== move.by) {
      this.turnAccumulator = { by: move.by, captures: 0, promoted: false };
    }
    this.turnAccumulator.captures += move.captures.length;
    this.turnAccumulator.promoted ||= move.promoted;
    if (!move.turnCompleted) return;

    const { by, captures, promoted } = this.turnAccumulator;
    this.turnAccumulator = null;
    const prefix = by === "player" ? "player" : "bot";
    if (captures > 1) this.bot.onGameEvent(`${prefix}MultiCapture`);
    else if (captures === 1) this.bot.onGameEvent(`${prefix}Capture`);
    if (promoted) this.bot.onGameEvent(`${prefix}King`);
  }

  #onTurn(turn) {
    if (this.bot && turn.turn === "player" && !turn.continuing && this.isActive()) this.bot.startPlayerTurnTimer();
  }
}
