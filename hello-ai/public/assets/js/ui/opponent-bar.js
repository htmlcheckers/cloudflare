import { el } from "./dom.js";

export class OpponentBar {
  constructor({
    container,
    i18n,
    now = () => Date.now(),
    graceMs = 60000,
    setIntervalTimer = (callback, ms) => setInterval(callback, ms),
    clearIntervalTimer = (id) => clearInterval(id),
    onClaimWin = () => {}
  }) {
    this.container = container;
    this.i18n = i18n;
    this.now = now;
    this.graceMs = graceMs;
    this.setIntervalTimer = setIntervalTimer;
    this.clearIntervalTimer = clearIntervalTimer;
    this.onClaimWin = onClaimWin;
    this.root = null;
    this.timer = null;
    this.unsubscribe = i18n.onChange ? i18n.onChange(() => this.#render()) : null;
    this.resetConnection();
  }

  setSelfOffline(offline) {
    this.selfOffline = Boolean(offline);
    if (this.selfOffline) {
      this.#clearTimer();
      this.connectionState = "offline";
      this.disconnectedAt = null;
      this.claimAvailable = false;
    } else if (this.connectionState === "offline") {
      this.resetConnection();
    }
    this.#render();
  }

  show({ name, color, playerName, playerColor, actions = null }) {
    this.hide();
    this.name = name || this.#t("onlineOpponent");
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
        this.countdownEl = el("span", { class: "opponent-countdown" }),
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
      this.actionsEl = el("div", { class: "opponent-actions" }),
      this.claimButton = el("button", {
        class: "opponent-claim-win",
        type: "button",
        hidden: true,
        onclick: () => this.onClaimWin()
      }, this.#t("onlineClaimWin"))
    );
    this.actionsEl.append(this.claimButton);
    if (actions) this.actionsEl.append(actions);
    if (boardRow && boardRow.parentElement === this.container) this.container.insertBefore(this.root, boardRow);
    else this.container.prepend(this.root);
    this.container.classList.add("has-opponent-bar");
    this.#render();
  }

  hide() {
    this.#clearTimer();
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
    this.#clearTimer();
    this.connectionState = this.selfOffline ? "offline" : "connected";
    this.disconnectedAt = null;
    this.claimAvailable = false;
    this.#render();
  }

  setOpponentName(name) {
    if (name) this.name = name;
    this.#render();
  }

  setTurnMessage(message) {
    if (this.turnEl) this.turnEl.textContent = message || "";
  }

  handleEvent(event) {
    if (event.type === "hello") {
      this.setOpponentName(event.name);
    } else if (event.type === "disconnected") {
      if (this.selfOffline) {
        this.#clearTimer();
        this.connectionState = "offline";
        this.disconnectedAt = null;
        this.claimAvailable = false;
        this.#render();
        return;
      }
      this.#clearTimer();
      this.connectionState = "reconnecting";
      this.disconnectedAt = this.now();
      this.claimAvailable = false;
      this.timer = this.setIntervalTimer(() => this.#render(), 1000);
      if (this.timer && typeof this.timer.unref === "function") this.timer.unref();
      this.#render();
    } else if (event.type === "reconnected") {
      this.resetConnection();
    } else if (event.type === "abandon-available") {
      if (this.selfOffline) {
        this.#clearTimer();
        this.claimAvailable = false;
        this.#render();
        return;
      }
      this.#clearTimer();
      this.connectionState = "disconnected";
      this.claimAvailable = true;
      this.#render();
    }
  }

  #t(key, params) {
    return this.i18n.t(key, params);
  }

  #clearTimer() {
    if (this.timer !== null) this.clearIntervalTimer(this.timer);
    this.timer = null;
  }

  #render() {
    if (!this.root) return;
    this.root.dataset.connection = this.connectionState;
    this.colorEl.textContent = this.#t(this.color);
    this.nameEl.textContent = this.name;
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
    if (this.disconnectedAt !== null && !this.claimAvailable) {
      const remaining = Math.max(0, this.graceMs - (this.now() - this.disconnectedAt));
      const seconds = Math.ceil(remaining / 1000);
      this.countdownEl.textContent = this.#t("onlineClaimCountdown", {
        time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
      });
    } else {
      this.countdownEl.textContent = "";
    }
    this.claimButton.hidden = !this.claimAvailable;
  }
}
