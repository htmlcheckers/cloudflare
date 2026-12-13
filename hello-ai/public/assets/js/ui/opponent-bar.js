import { el } from "./dom.js";

export class OpponentBar {
  constructor({
    container,
    i18n,
    onPresence = () => {}
  }) {
    this.container = container;
    this.i18n = i18n;
    this.onPresence = onPresence;
    this.presence = null;
    this.myTurn = false;
    this.turnMessage = "";
    this.root = null;
    this.unsubscribe = i18n.onChange ? i18n.onChange(() => this.#render()) : null;
    this.resetConnection();
  }

  /** Link state from the rendezvous until the game channel reports it. Game events own the reconnecting state. */
  setPresence(state) {
    if (this.selfOffline || this.connectionState === "reconnecting") return;
    this.connectionState = state;
    this.#render();
  }

  setSelfOffline(offline) {
    this.selfOffline = Boolean(offline);
    if (this.selfOffline) {
      this.connectionState = "offline";
    } else if (this.connectionState === "offline") {
      this.resetConnection();
    }
    this.#render();
  }

  show({ name, color, playerName, playerColor, seatOpen = false, actions = null }) {
    this.hide();
    this.name = name || this.#t("onlineOpponent");
    this.seatOpen = Boolean(seatOpen);
    this.color = color === "black" ? "black" : "white";
    this.playerName = playerName || this.#t("onlineYou");
    this.playerColor = playerColor === "black" ? "black" : "white";
    this.resetConnection();
    const boardRow = this.container.querySelector("#board-row");
    this.root = el(
      "section",
      { class: "opponent-bar", "aria-label": this.#t("onlineOpponent") },
      this.statusEl = el(
        "div",
        { class: "opponent-status" },
        this.connectionDot = el("span", { class: "opponent-connection-dot", "aria-hidden": "true" }),
        this.connectionEl = el("span", { class: "opponent-connection" }),
        this.turnEl = el("span", { class: "opponent-turn", role: "status", "aria-live": "polite" })
      ),
      this.matchupEl = el(
        "div",
        { class: "opponent-matchup" },
        el(
          "span",
          { class: "opponent-side opponent-player" },
          el("span", { class: `opponent-piece opponent-piece-${this.playerColor}`, "aria-hidden": "true" }),
          this.playerColorEl = el("span", { class: "opponent-color" }),
          this.playerNameEl = el("strong", { class: "opponent-player-name" })
        ),
        el("span", { class: "opponent-vs" }, this.#t("onlineVersus")),
        el(
          "span",
          { class: "opponent-side opponent-other-player" },
          this.nameEl = el("strong", { class: "opponent-name" }),
          this.colorEl = el("span", { class: "opponent-color" }),
          el("span", { class: `opponent-piece opponent-piece-${this.color}`, "aria-hidden": "true" })
        )
      ),
      this.actionsEl = el("div", { class: "opponent-actions" })
    );
    if (actions) this.actionsEl.append(actions);
    this.turnEl.textContent = this.turnMessage;
    if (boardRow && boardRow.parentElement === this.container) this.container.insertBefore(this.root, boardRow);
    else this.container.prepend(this.root);
    this.container.classList.add("has-opponent-bar");
    this.#render();
  }

  hide() {
    if (this.root) this.root.remove();
    this.root = null;
    this.container.classList.remove("has-opponent-bar");
  }

  dispose() {
    this.hide();
    if (this.unsubscribe) this.unsubscribe();
    this.unsubscribe = null;
  }

  resetConnection() {
    this.connectionState = this.selfOffline ? "offline" : "connected";
    this.#render();
  }

  /** A joiner took the seat: the name replaces "Seat open". */
  setOpponentName(name) {
    if (!name) return;
    this.name = name;
    this.seatOpen = false;
    this.#render();
  }

  /** Creator's room with nobody seated yet. */
  setSeatOpen(open) {
    this.seatOpen = Boolean(open);
    this.#render();
  }

  /** `myTurn` marks the header (edge highlight) when the local player is to move. */
  setTurnMessage(message, { myTurn = false } = {}) {
    this.myTurn = Boolean(myTurn);
    this.turnMessage = message || "";
    if (this.turnEl) this.turnEl.textContent = this.turnMessage;
    this.#render();
  }

  handleEvent(event) {
    if (event.type === "hello") {
      this.setOpponentName(event.name);
    } else if (event.type === "disconnected") {
      this.connectionState = this.selfOffline ? "offline" : "reconnecting";
      this.#render();
    } else if (event.type === "reconnected") {
      this.resetConnection();
    }
  }

  #t(key, params) {
    return this.i18n.t(key, params);
  }

  #notifyPresence() {
    if (this.presence === this.connectionState) return;
    this.presence = this.connectionState;
    this.onPresence(this.presence);
  }

  #render() {
    this.#notifyPresence();
    if (!this.root) return;
    this.root.dataset.connection = this.connectionState;
    this.root.classList.toggle("is-my-turn", this.myTurn === true);
    this.root.classList.toggle("is-seat-open", this.seatOpen === true);
    this.colorEl.textContent = this.#t(this.color);
    this.nameEl.textContent = this.seatOpen ? this.#t("onlineSeatOpen") : this.name;
    this.playerColorEl.textContent = this.#t(this.playerColor);
    this.playerNameEl.textContent = this.playerName;
    const stateKey = this.connectionState === "connected"
      ? "onlineConnectionConnected"
      : this.connectionState === "offline"
        ? "onlineYouAreOffline"
        : this.connectionState === "reconnecting"
        ? "onlineConnectionReconnecting"
        : "onlineConnectionDisconnected";
    this.connectionEl.textContent = this.#t(stateKey);
    this.connectionDot.setAttribute("aria-label", this.#t(stateKey));
  }
}
