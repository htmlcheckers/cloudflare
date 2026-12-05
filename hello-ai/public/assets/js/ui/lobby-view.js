import { el } from "./dom.js";

/**
 * The online lobby screen. Pure view: it renders what it is told (status,
 * open games) and reports what the player chose through `actions`.
 *
 * actions: { onHost({ruleset, color, visibility}), onQuickMatch(ruleset), onJoin(listing),
 *            onJoinInvite(text), onCancelHost(), onName(name), onBack(), onCopy(url), onShare(url) }
 *
 * Messages: `setError` (red, role="alert") and `setNotice` (neutral, role="status") are
 * mutually exclusive: showing one clears the other.
 */
export class LobbyView {
  constructor({ gameEl, i18n, actions, name = "", canShare = false }) {
    this.gameEl = gameEl;
    this.i18n = i18n;
    this.actions = actions;
    this.name = name;
    this.canShare = canShare;
    this.root = null;
    this.inviteField = null;
    this.listings = [];
    this.myId = null;
    this.busy = false;
  }

  #t(key, params) {
    return this.i18n.t(key, params);
  }

  show() {
    this.hide();
    const t = (key) => this.#t(key);
    const input = (id, value, placeholder = "") => el("input", { id, type: "text", value, placeholder, maxlength: id === "lobby-invite" ? 1500 : 20, autocomplete: "off" });
    const select = (id, choices) => {
      const node = el("select", { id });
      choices.forEach(([value, label]) => node.append(el("option", { value }, label)));
      return node;
    };
    this.nameInput = input("lobby-name", this.name);
    this.nameInput.addEventListener("change", () => this.actions.onName(this.nameInput.value));
    this.ruleset = select("lobby-ruleset", [["international", t("internationalDraughts")], ["british", t("britishDraughts")]]);
    this.color = select("lobby-color", [["white", t("white")], ["black", t("black")]]);
    this.visibility = select("lobby-visibility", [["public", t("onlineHostPublic")], ["private", t("onlineHostPrivate")]]);
    this.inviteInput = input("lobby-invite", "", t("onlineInviteLabel"));
    this.statusEl = el("div", { class: "lobby-status", role: "status", "aria-live": "polite" });
    this.errorEl = el("div", { class: "lobby-error", role: "alert" });
    this.noticeEl = el("div", { class: "lobby-notice", role: "status", "aria-live": "polite" });
    this.listEl = el("ul", { class: "lobby-list", id: "lobby-list", "aria-label": t("onlineOpenGames") });
    this.waitingEl = el("div", { class: "lobby-waiting", hidden: true });
    this.hostButton = el("button", { class: "menu-item menu-action", id: "lobby-host", type: "button", onclick: () => this.#host() }, t("onlineHost"));
    this.quickButton = el("button", { class: "menu-item menu-action", id: "lobby-quick", type: "button", onclick: () => this.actions.onQuickMatch(this.ruleset.value) }, t("onlineQuickMatch"));
    this.joinInviteButton = el("button", { class: "menu-item menu-action", id: "lobby-join-invite", type: "button", onclick: () => this.actions.onJoinInvite(this.inviteInput.value.trim()) }, t("onlineInviteJoin"));
    const row = (label, control, id) =>
      el("div", { class: "setup-control", id: `${id}-control` }, el("label", { class: "submenu", for: control.id }, label), control);

    this.root = el(
      "div",
      { id: "lobby", class: "menu menu-lobby", role: "dialog", "aria-labelledby": "lobby-title" },
      el("div", { class: "menu-title", id: "lobby-title" }, t("onlineLobby")),
      this.statusEl,
      this.errorEl,
      this.noticeEl,
      row(t("onlineName"), this.nameInput, "lobby-name"),
      row(t("ruleset"), this.ruleset, "lobby-ruleset"),
      row(t("playerColor"), this.color, "lobby-color"),
      row(t("onlineHost"), this.visibility, "lobby-visibility"),
      this.hostButton,
      this.quickButton,
      this.waitingEl,
      el("div", { class: "lobby-games-title submenu" }, t("onlineOpenGames")),
      this.listEl,
      row(t("onlineInviteLabel"), this.inviteInput, "lobby-invite"),
      this.joinInviteButton,
      el("p", { class: "lobby-privacy" }, t("onlinePrivacyNotice")),
      el("button", { class: "submenu setup-back", id: "lobby-back", type: "button", onclick: () => this.actions.onBack() }, t("back"))
    );
    this.gameEl.appendChild(this.root);
    this.#renderListings();
  }

  hide() {
    if (this.root) this.root.remove();
    this.root = null;
    this.inviteField = null;
  }

  get visible() {
    return Boolean(this.root && this.root.isConnected);
  }

  #host() {
    this.actions.onHost({ ruleset: this.ruleset.value, color: this.color.value, visibility: this.visibility.value });
  }

  setStatus({ state, peers = 0 }) {
    if (!this.root) return;
    const key = {
      connecting: "onlineStatusConnecting",
      seed: "onlineStatusSeed",
      online: "onlineStatusOnline",
      failed: "onlineFailed",
      stopped: "onlineStatusOffline",
      idle: "onlineStatusOffline"
    }[state] || "onlineStatusOffline";
    this.statusEl.textContent = this.#t(key, { peers });
    this.statusEl.dataset.state = state;
  }

  /** Red message for failures. Showing one clears the neutral notice. */
  setError(key) {
    if (!this.root) return;
    this.errorEl.textContent = key ? this.#t(key) : "";
    if (key) this.noticeEl.textContent = "";
  }

  /** Neutral message for success and hints ("Link copied"). Showing one clears the error. */
  setNotice(key) {
    if (!this.root) return;
    this.noticeEl.textContent = key ? this.#t(key) : "";
    if (key) this.errorEl.textContent = "";
  }

  /** Select the invite link so the player can copy it by hand. Returns false if there is no field. */
  selectInviteField() {
    const field = this.inviteField;
    if (!field || !field.isConnected) return false;
    field.focus();
    field.select();
    return true;
  }

  setBusy(busy) {
    this.busy = busy;
    if (!this.root) return;
    for (const button of [this.hostButton, this.quickButton, this.joinInviteButton]) button.disabled = busy;
    this.root.setAttribute("aria-busy", String(busy));
    this.#renderListings();
  }

  setListings(listings, myId) {
    this.listings = listings;
    this.myId = myId;
    this.#renderListings();
  }

  #renderListings() {
    if (!this.root) return;
    const rows = this.listings.map((l) => {
      const mine = l.owner === this.myId;
      const label = `${l.name} · ${this.#t(l.ruleset === "british" ? "britishDraughts" : "internationalDraughts")} · ${this.#t(l.color)}`;
      return el(
        "li",
        { class: "lobby-game", "data-key": l.key },
        el("span", { class: "lobby-game-name" }, mine ? `${label} ${this.#t("onlineYou")}` : label),
        mine ? null : el("button", { class: "lobby-join", type: "button", disabled: this.busy, onclick: () => this.actions.onJoin(l) }, this.#t("onlineJoin"))
      );
    });
    this.listEl.replaceChildren(...(rows.length ? rows : [el("li", { class: "lobby-empty" }, this.#t("onlineNoGames"))]));
  }

  /** Waiting for someone to join the game we host. `inviteUrl` is the link for private games. */
  setWaiting(waiting, inviteUrl = null) {
    if (!this.root) return;
    this.waitingEl.hidden = !waiting;
    this.waitingEl.replaceChildren();
    this.inviteField = null;
    if (!waiting) return;
    this.waitingEl.append(el("div", {}, this.#t("onlineWaiting")));
    if (inviteUrl) {
      const field = el("input", { class: "lobby-invite-url", type: "text", readonly: true, value: inviteUrl, "aria-label": this.#t("onlineCopyLink") });
      this.inviteField = field;
      this.waitingEl.append(
        field,
        el("button", { class: "submenu", id: "lobby-copy", type: "button", onclick: () => this.actions.onCopy(inviteUrl) }, this.#t("onlineCopyLink"))
      );
      if (this.canShare) {
        this.waitingEl.append(
          el("button", { class: "submenu", id: "lobby-share", type: "button", onclick: () => this.actions.onShare(inviteUrl) }, this.#t("onlineShare"))
        );
      }
    }
    this.waitingEl.append(el("button", { class: "submenu", id: "lobby-cancel", type: "button", onclick: () => this.actions.onCancelHost() }, this.#t("onlineCancel")));
  }
}
