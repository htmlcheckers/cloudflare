import { el } from "./dom.js";

/**
 * In-game controls for online play: resign, draw offers, rematch offers,
 * connection notices. Driven by RemoteOpponent events.
 */
export class OnlineControls {
  constructor({ container, i18n, remote, onRematchAgreed = () => {} }) {
    this.container = container;
    this.i18n = i18n;
    this.remote = remote;
    this.notice = el("div", { class: "online-notice", role: "status", "aria-live": "polite" });
    this.actionsEl = el("div", { class: "online-actions" });
    this.root = el("div", { id: "online-controls", class: "online-controls" }, this.notice, this.actionsEl);
    container.appendChild(this.root);
    this.showIdle();
  }

  #t(key) {
    return this.i18n.t(key);
  }

  #button(key, onclick, id) {
    return el("button", { class: "online-button", type: "button", id, onclick }, this.#t(key));
  }

  setNotice(key) {
    this.notice.textContent = key ? this.#t(key) : "";
  }

  showIdle() {
    this.actionsEl.replaceChildren(
      this.#button("resign", () => this.remote.resign(), "online-resign"),
      this.#button("offerDraw", () => {
        this.remote.offerDraw();
        this.setNotice("onlineDrawSent");
      }, "online-draw")
    );
  }

  showOffer(acceptKey, onAccept, onDecline) {
    this.actionsEl.replaceChildren(
      this.#button("drawAccept", onAccept, "online-accept"),
      this.#button("drawDecline", onDecline, "online-decline")
    );
  }

  /** Remove the game buttons once the game is over (rematch is offered by the overlay). */
  gameOver() {
    this.actionsEl.replaceChildren();
  }

  handle(event) {
    switch (event.type) {
      case "draw-offer":
        this.setNotice("drawOffered");
        this.showOffer("drawAccept", () => { this.remote.answerDraw(true); }, () => {
          this.remote.answerDraw(false);
          this.setNotice("");
          this.showIdle();
        });
        break;
      case "draw-declined":
        this.setNotice("drawDeclined");
        break;
      case "rematch-offer":
        this.setNotice("rematchOffered");
        this.showOffer("drawAccept", () => this.remote.answerRematch(true), () => { this.remote.answerRematch(false); this.setNotice(""); });
        break;
      case "rematch-declined":
        this.setNotice("rematchDeclined");
        break;
      case "disconnected":
        this.setNotice("onlineOpponentDisconnected");
        break;
      case "reconnected":
        this.setNotice("onlineReconnected");
        break;
      case "abandon-available":
        this.setNotice("onlineOpponentDisconnected");
        this.actionsEl.replaceChildren(this.#button("onlineClaimWin", () => this.remote.claimAbandon(), "online-claim"));
        break;
      case "problem":
        this.setNotice("onlineProblem");
        this.gameOver();
        break;
      default:
        break;
    }
  }

  dispose() {
    this.root.remove();
  }
}
