import { el } from "./dom.js";

const RESIGN_CONFIRM_MS = 5000;

const defaultSchedule = (callback, ms) => {
  const id = setTimeout(callback, ms);
  return () => clearTimeout(id);
};

/**
 * In-game controls for online play: resign (with inline confirmation), draw offers,
 * rematch offers, connection notices. Driven by RemoteOpponent events.
 *
 * `schedule(callback, ms)` returns a cancel function (injectable for tests).
 */
export class OnlineControls {
  constructor({
    container,
    i18n,
    remote,
    onRematchAgreed = () => {},
    schedule = defaultSchedule
  }) {
    this.container = container;
    this.i18n = i18n;
    this.remote = remote;
    this.schedule = schedule;
    this.cancelConfirm = null;
    this.notice = el("div", { class: "online-notice", role: "status", "aria-live": "polite" });
    this.inviteEl = el("div", { class: "online-invite", id: "online-invite", hidden: true });
    this.actionsEl = el("div", { class: "online-actions" });
    this.content = el("div", { id: "online-controls", class: "online-controls" }, this.inviteEl, this.notice, this.actionsEl);
    this.root = el(
      "details",
      { id: "online-controls-menu", class: "online-controls-menu" },
      el("summary", {}, this.#t("onlineGameActions")),
      this.content
    );
    container.appendChild(this.root);
    this.showIdle();
  }

  #t(key) {
    return this.i18n.t(key);
  }

  #button(key, onclick, id) {
    return el("button", { class: "online-button", type: "button", id, onclick }, this.#t(key));
  }

  /** Every change of the action row goes through here so a pending confirmation is always dropped. */
  #setActions(...nodes) {
    if (this.cancelConfirm) {
      this.cancelConfirm();
      this.cancelConfirm = null;
    }
    this.actionsEl.replaceChildren(...nodes);
  }

  setNotice(key) {
    this.notice.textContent = key ? this.#t(key) : "";
  }

  /**
   * The creator's invite stays in the header while the seat is open: the link can be copied, shared
   * or cancelled. `onCopy(url)` resolves to true when the clipboard took it.
   */
  showInvite(url, { canShare = false, onCopy, onShare, onCancel }) {
    const field = el("input", { class: "online-invite-url", type: "text", readonly: true, value: url, "aria-label": this.#t("onlineCopyLink") });
    const copy = el("button", {
      class: "online-button", type: "button", id: "online-invite-copy",
      onclick: async () => {
        const copied = await onCopy(url);
        if (copied) this.setNotice("onlineLinkCopied");
        else {
          field.select();
          this.setNotice("onlineCopyManual");
        }
      }
    }, this.#t("onlineCopyLink"));
    const share = canShare
      ? el("button", { class: "online-button", type: "button", id: "online-invite-share", onclick: () => onShare(url) }, this.#t("onlineShare"))
      : null;
    const cancel = el("button", { class: "online-button", type: "button", id: "online-invite-cancel", onclick: () => onCancel() }, this.#t("onlineCancel"));
    this.inviteEl.replaceChildren(field, el("div", { class: "online-invite-actions" }, copy, share, cancel));
    this.inviteEl.hidden = false;
  }

  hideInvite() {
    this.inviteEl.replaceChildren();
    this.inviteEl.hidden = true;
  }

  showIdle() {
    this.#setActions(
      this.#button("resign", () => this.#askResign(), "online-resign"),
      this.#button("offerDraw", () => {
        this.remote.offerDraw();
        this.setNotice("onlineDrawSent");
      }, "online-draw")
    );
  }

  /** First click on Resign: ask "Resign the game?" and revert by itself after a few seconds. */
  #askResign() {
    const yes = this.#button("resignYes", () => {
      this.#setActions();
      this.setNotice("");
      this.remote.resign();
    }, "online-resign-yes");
    const no = this.#button("resignNo", () => this.#revertResign(), "online-resign-no");
    this.setNotice("resignConfirm");
    this.#setActions(yes, no);
    this.cancelConfirm = this.schedule(() => {
      this.cancelConfirm = null;
      this.#revertResign();
    }, RESIGN_CONFIRM_MS);
    no.focus();
  }

  #revertResign() {
    this.setNotice("");
    this.showIdle();
  }

  showOffer(acceptKey, onAccept, onDecline) {
    this.root.open = true;
    this.#setActions(
      this.#button("drawAccept", onAccept, "online-accept"),
      this.#button("drawDecline", onDecline, "online-decline")
    );
  }

  /** Remove the game buttons once the game is over (rematch is offered by the overlay). */
  gameOver() {
    this.#setActions();
    this.root.open = false;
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
      case "problem":
        this.setNotice("onlineProblem");
        this.gameOver();
        break;
      default:
        break;
    }
  }

  dispose() {
    this.#setActions();
    this.root.remove();
  }
}
