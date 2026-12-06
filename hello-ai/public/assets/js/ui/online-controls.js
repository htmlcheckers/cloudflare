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
    onCopyResume = null,
    onLeaveLater = null,
    isSelfOffline = () => false,
    schedule = defaultSchedule
  }) {
    this.container = container;
    this.i18n = i18n;
    this.remote = remote;
    this.onCopyResume = onCopyResume;
    this.onLeaveLater = onLeaveLater;
    this.isSelfOffline = isSelfOffline;
    this.schedule = schedule;
    this.cancelConfirm = null;
    this.notice = el("div", { class: "online-notice", role: "status", "aria-live": "polite" });
    this.actionsEl = el("div", { class: "online-actions" });
    this.resumeEl = null;
    this.resumeInput = null;
    const children = [this.notice, this.actionsEl];
    if (typeof onCopyResume === "function") {
      this.resumeInput = el("input", {
        id: "online-resume-url",
        class: "online-resume-url",
        type: "text",
        readonly: true,
        hidden: true,
        "aria-label": this.#t("onlineCopyResumeLink")
      });
      this.resumeEl = el(
        "div",
        { id: "online-resume-section", class: "online-resume-section" },
        this.#button("onlineCopyResumeLink", () => this.#copyResume(), "online-copy-resume"),
        el("p", { id: "online-resume-warning", class: "online-resume-warning" }, this.#t("onlineResumeLinkWarning")),
        this.resumeInput
      );
      children.push(this.resumeEl);
    }
    this.content = el("div", { id: "online-controls", class: "online-controls" }, ...children);
    this.root = el(
      "details",
      { id: "online-controls-menu", class: "online-controls-menu" },
      el("summary", {}, this.#t("onlineGameActions")),
      this.content
    );
    container.appendChild(this.root);
    this.showIdle();
  }

  async #copyResume() {
    if (!this.onCopyResume) return;
    const result = await this.onCopyResume();
    if (!result) return;
    if (result.copied) {
      if (this.resumeInput) this.resumeInput.hidden = true;
      this.setNotice("onlineResumeLinkCopied");
    } else if (result.url && this.resumeInput) {
      this.resumeInput.value = result.url;
      this.resumeInput.hidden = false;
      this.resumeInput.focus();
      this.resumeInput.select();
      this.setNotice("onlineCopyManual");
    }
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

  showIdle() {
    const actions = [
      this.#button("resign", () => this.#askResign(), "online-resign"),
      this.#button("offerDraw", () => {
        this.remote.offerDraw();
        this.setNotice("onlineDrawSent");
      }, "online-draw")
    ];
    if (typeof this.onLeaveLater === "function") {
      actions.push(this.#button("onlineLeaveContinue", () => this.onLeaveLater(), "online-leave-later"));
    }
    this.#setActions(...actions);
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
    if (this.resumeEl) this.resumeEl.hidden = true;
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
      case "abandon-available":
        if (this.isSelfOffline()) {
          this.setNotice("onlineYouAreOffline");
          return;
        }
        this.setNotice("onlineOpponentDisconnected");
        this.#setActions(this.#button("onlineClaimWin", () => this.remote.claimAbandon(), "online-claim"));
        this.root.open = true;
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
