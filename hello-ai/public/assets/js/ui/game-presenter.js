import { el } from "./dom.js";

/**
 * Connects the game (events from GameSession) to the screen: board rendering,
 * "whose turn" message, sound effects and the game-over dialog.
 */
export class GamePresenter {
  constructor({ bus, session, boardView, i18n, sound, scores, getPersona = () => null, messagesEl, gameEl, onExit, onRematch = onExit }) {
    this.session = session;
    this.boardView = boardView;
    this.i18n = i18n;
    this.sound = sound;
    this.scores = scores;
    this.getPersona = getPersona;
    this.messagesEl = messagesEl;
    this.gameEl = gameEl;
    this.opponentBar = null;
    this.onExit = onExit;
    this.onRematch = onRematch;
    this.timers = new Set();
    this.overState = { notice: "", disabled: false, label: "" };
    this.overNoticeEl = null;
    this.overRematchButton = null;

    bus.on("game:configured", (e) => this.#onConfigured(e));
    bus.on("game:started", (e) => this.#onStarted(e));
    bus.on("game:undone", () => this.#onStarted({ resumed: true }));
    bus.on("game:move", (e) => this.#onMove(e));
    bus.on("game:turn", () => this.refreshTurn());
    bus.on("game:frozen", () => this.refreshTurn());
    bus.on("game:over", (e) => this.#onOver(e));
    bus.on("game:stopped", () => this.#onStopped());
    i18n.onChange(() => this.refreshTurn());
  }

  init() {
    this.boardView.buildGrid(this.session.ruleset);
    this.boardView.setOrientation(this.session.humanColor);
    this.boardView.render(this.session.state);
  }

  setForcedHighlight(enabled) {
    this.boardView.highlightForced = enabled;
  }

  setOpponentBar(bar) {
    this.opponentBar = bar;
    if (this.session.opponentKind === "remote") this.refreshTurn();
  }

  get forcedHighlight() {
    return this.boardView.highlightForced;
  }

  dispose() {
    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();
    this.closeGameOver();
  }

  /** Removes the game-over dialog (it is attached to the document body, not to the game container). */
  closeGameOver() {
    this.gameEl.ownerDocument.getElementById("game-over")?.remove();
    this.#resetGameOverState();
  }

  /** Feedback line inside the game-over dialog (online rematch). Remembered until the next game starts. */
  setGameOverNotice(text) {
    this.overState.notice = text || "";
    this.#applyGameOverState();
  }

  disableRematch(disabled) {
    this.overState.disabled = Boolean(disabled);
    this.#applyGameOverState();
  }

  /** Replace the Rematch button text (for example by "Accept"); an empty value restores the default. */
  setRematchLabel(text) {
    this.overState.label = text || "";
    this.#applyGameOverState();
  }

  #resetGameOverState() {
    this.overState = { notice: "", disabled: false, label: "" };
    this.overNoticeEl = null;
    this.overRematchButton = null;
  }

  #applyGameOverState() {
    if (this.overNoticeEl) this.overNoticeEl.textContent = this.overState.notice;
    if (this.overRematchButton) {
      this.overRematchButton.disabled = this.overState.disabled;
      this.overRematchButton.textContent = this.overState.label || this.i18n.t("rematchGame");
    }
  }

  #onConfigured({ changed }) {
    if (changed.includes("ruleset")) {
      this.boardView.buildGrid(this.session.ruleset);
      this.boardView.render(this.session.state);
    }
    this.boardView.setOrientation(this.session.humanColor);
  }

  #onStarted({ resumed = false } = {}) {
    if (!resumed) this.closeGameOver();
    if (this.boardView.squares.length !== this.session.state.squares.length) {
      this.boardView.buildGrid(this.session.ruleset);
    }
    this.boardView.setOrientation(this.session.humanColor);
    this.boardView.render(this.session.state);
  }

  #onStopped() {
    this.dispose();
    this.boardView.setInteractive({ movable: [], forced: [] });
    this.boardView.render(this.session.state);
    this.messagesEl.textContent = "";
  }

  #onMove(move) {
    this.sound.play(move.captures.length > 0 ? "take" : "move");
    this.boardView.render(this.session.state, move);
    this.boardView.announce(this.#describeMove(move));
  }

  #describeMove(move) {
    const player = this.i18n.t(move.color === "black" ? "black" : "white");
    const key = move.captures.length > 0 ? "moveAnnouncedCapture" : "moveAnnounced";
    return this.i18n.t(key, { player, from: move.from, to: move.to, count: move.captures.length });
  }

  /** Who may move what, plus the "your turn" message. */
  refreshTurn() {
    const session = this.session;
    if (session.status !== "playing") return;
    let message = "";
    let myTurn = false;
    if (session.isHumanTurn()) {
      myTurn = true;
      const legal = session.getLegalMoves();
      this.boardView.setInteractive({
        movable: [...legal.keys()],
        forced: session.getForcedCaptureSquares()
      });
      message = this.i18n.t(
        session.opponentKind === "remote"
          ? "yourTurn"
          : session.humanColor === "white" ? "whiteTurn" : "blackTurn"
      );
    } else {
      this.boardView.setInteractive({ movable: [], forced: [] });
      if (session.frozen) {
        message = this.i18n.t("gameFrozen");
      } else if (session.opponentKind === "remote") {
        message = this.i18n.t("opponentTurn", {
          name: session.opponent.peerName || this.i18n.t("onlineOpponent")
        });
      } else {
        message = this.i18n.t("computerThinking");
      }
    }
    if (session.opponentKind === "remote" && this.opponentBar) {
      this.opponentBar.setTurnMessage(message, { myTurn });
      this.messagesEl.textContent = "";
    } else {
      this.messagesEl.textContent = message;
    }
  }

  #onOver({ winnerColor, reason }) {
    this.boardView.setInteractive({ movable: [], forced: [] });
    if (this.session.opponentKind === "remote" && this.opponentBar) this.opponentBar.setTurnMessage("");
    // Let the last move be seen before the dialog appears.
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.#showGameOver(winnerColor, reason);
    }, 1000);
    this.timers.add(timer);
  }

  #showGameOver(winnerColor, reason) {
    const t = (key) => this.i18n.t(key);
    const rematchButton = el("button", { class: "game-over-button", type: "button" }, t("rematchGame"));
    const restartButton = el("button", { class: "game-over-button", type: "button" }, t("restartGame"));
    const persona = this.getPersona();
    const noticeEl = el("p", { class: "game-over-notice", role: "status" });
    const score = persona
      ? this.scores.getByPersona()[persona.firstName] || { player: 0, computer: 0 }
      : { player: 0, computer: 0 };
    const overlay = el(
      "div",
      {
        id: "game-over",
        class: "game-over",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "game-over-title"
      },
      el(
        "div",
        { class: "game-over-card" },
        el("h2", { id: "game-over-title" }, t("gameOver")),
        el("p", {}, winnerColor ? t(winnerColor === "white" ? "whiteWins" : "blackWins") : t(reason === "draw" || reason === "limit" ? "drawGame" : "gameAborted")),
        this.session.opponentKind === "remote"
          ? null
          : el("p", { class: "game-over-score" },
            persona ? el("span", { class: "game-over-name" }, persona.firstName) : null,
            el("span", { class: "game-over-stats" }, `${persona ? " · " : ""}${t("player")} ${Number(score.player) || 0} · ${t("computer")} ${Number(score.computer) || 0}`)),
        noticeEl,
        el("div", { class: "game-over-actions" }, rematchButton, restartButton)
      )
    );
    this.gameEl.ownerDocument.body.appendChild(overlay);
    rematchButton.addEventListener("click", () => this.onRematch());
    restartButton.addEventListener("click", () => this.onExit());
    this.overNoticeEl = noticeEl;
    this.overRematchButton = rematchButton;
    overlay.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      const buttons = [rematchButton, restartButton].filter((button) => !button.disabled);
      if (!buttons.length) {
        event.preventDefault();
        return;
      }
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      const active = overlay.ownerDocument.activeElement;
      if (event.shiftKey && (active === first || !buttons.includes(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !buttons.includes(active))) {
        event.preventDefault();
        first.focus();
      }
    });
    this.#applyGameOverState();
    rematchButton.focus();
  }
}
