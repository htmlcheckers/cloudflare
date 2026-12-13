/**
 * Undo and hint buttons under the board. Shown only in a running game against the computer.
 * Undo is offered on easy only; the hint is the strongest level's choice, shown on the board.
 */
const REFRESH_EVENTS = ["game:started", "game:move", "game:turn", "game:frozen", "game:over", "game:stopped", "game:undone"];

export class GameTools {
  constructor({ bus, session, boardView, i18n, root, undoButton, hintButton }) {
    this.session = session;
    this.boardView = boardView;
    this.i18n = i18n;
    this.root = root;
    this.undoButton = undoButton;
    this.hintButton = hintButton;

    undoButton.addEventListener("click", () => this.session.undo());
    hintButton.addEventListener("click", () => this.#showHint());
    // Any change of the position makes an earlier hint stale.
    for (const type of REFRESH_EVENTS) bus.on(type, () => this.#onChange());
    i18n.onChange(() => this.#applyLanguage());
    this.#applyLanguage();
    this.refresh();
  }

  refresh() {
    const session = this.session;
    const inGame = session.status === "playing" && session.opponentKind === "computer";
    this.root.hidden = !inGame;
    this.undoButton.hidden = !(inGame && session.difficulty === "easy");
    this.undoButton.disabled = !session.canUndo();
    this.hintButton.disabled = !session.isHumanTurn();
  }

  #onChange() {
    this.boardView.clearHint();
    this.refresh();
  }

  #showHint() {
    const move = this.session.suggestMove();
    if (!move) {
      this.boardView.announce(this.i18n.t("hintNone"));
      return;
    }
    this.boardView.showHint(move.from, move.to);
    this.boardView.announce(this.i18n.t("hintShown", { from: move.from, to: move.to }));
  }

  #applyLanguage() {
    this.undoButton.textContent = this.i18n.t("undoMove");
    this.hintButton.textContent = this.i18n.t("hintMove");
  }
}
