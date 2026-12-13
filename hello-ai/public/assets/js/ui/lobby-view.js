import { el } from "./dom.js";

/**
 * The online lobby screen. Pure view: it renders what it is told (status,
 * open games) and reports what the player chose through `actions`.
 *
 * Layout follows the main menu: a title, a primary action, secondary actions,
 * a divider and a footer. Sub-screens (my games, create, invite) reuse the
 * computer-setup look (setup-control rows, start-button, setup-back).
 *
 * actions: { onHost({ruleset, color, visibility}), onJoin(listing), onRetry(),
 *            onJoinInvite(text), onCancelHost(), onName(name), onBack(), onCopy(url), onShare(url),
 *            onAbandonGame(id), onProposeDraw(id) } (the last two resolve to true once the server has recorded them)
 *
 * Messages: `setError` (red, role="alert") and `setNotice` (neutral, role="status") are
 * mutually exclusive: showing one clears the other.
 */
export class LobbyView {
  constructor({
    gameEl,
    i18n,
    actions,
    name = "",
    canShare = false,
    storage = null,
    waitingTimeoutMs = 600000,
    now = () => Date.now(),
    setTimer = (callback, ms) => setTimeout(callback, ms),
    clearTimer = (id) => clearTimeout(id),
    setIntervalTimer = (callback, ms) => setInterval(callback, ms),
    clearIntervalTimer = (id) => clearInterval(id)
  }) {
    this.gameEl = gameEl;
    this.i18n = i18n;
    this.actions = actions;
    this.name = name;
    this.canShare = canShare;
    this.storage = storage;
    this.root = null;
    this.inviteField = null;
    this.listings = [];
    this.drawOffered = new Set();
    this.busy = false;
    this.joiningKey = null;
    this.screens = null;
    this.screen = "main";
    this.waiting = false;
    this.waitingTimeoutMs = waitingTimeoutMs;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.setIntervalTimer = setIntervalTimer;
    this.clearIntervalTimer = clearIntervalTimer;
    this.waitingTimeout = null;
    this.waitingInterval = null;
    this.waitingStartedAt = 0;
    this.hideIpAvailable = false;
    this.hideIpEnabled = false;
    this.myGames = [];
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
    const row = (label, control, id) =>
      el("div", { class: "setup-control", id: `${id}-control` }, el("label", { class: "submenu", for: control.id }, label), control);
    const back = (name) =>
      el("button", { class: "submenu setup-back lobby-return", id: `lobby-return-${name}`, type: "button", onclick: () => this.#show("main") }, t("back"));

    // --- fields -------------------------------------------------------------
    const rememberedRuleset = this.#stored("onlineRuleset", "international");
    const rememberedColor = this.#stored("onlineColor", "white");
    const rememberedVisibility = this.#stored("onlineVisibility", "public");
    this.nameInput = input("lobby-name", this.name);
    this.nameInput.addEventListener("change", () => this.actions.onName(this.nameInput.value));
    this.ruleset = select("lobby-ruleset", [["international", t("internationalDraughts")], ["british", t("britishDraughts")]]);
    this.color = select("lobby-color", [["white", t("white")], ["black", t("black")]]);
    this.visibility = select("lobby-visibility", [["public", t("onlineHostPublic")], ["private", t("onlineHostPrivate")]]);
    this.ruleset.value = ["international", "british"].includes(rememberedRuleset) ? rememberedRuleset : "international";
    this.color.value = ["white", "black"].includes(rememberedColor) ? rememberedColor : "white";
    this.visibility.value = ["public", "private"].includes(rememberedVisibility) ? rememberedVisibility : "public";
    this.ruleset.addEventListener("change", () => this.#store("onlineRuleset", this.ruleset.value));
    this.color.addEventListener("change", () => this.#store("onlineColor", this.color.value));
    this.visibility.addEventListener("change", () => this.#store("onlineVisibility", this.visibility.value));
    this.inviteInput = input("lobby-invite", "", t("onlineInviteLabel"));
    this.hideIpInput = el("input", { id: "lobby-hide-ip", type: "checkbox", disabled: true, checked: this.hideIpEnabled });
    this.hideIpInput.addEventListener("change", () => this.actions.onHideIp(this.hideIpInput.checked));
    this.hideIpLabel = el("label", { class: "lobby-hide-ip", for: "lobby-hide-ip", hidden: true }, this.hideIpInput, ` ${t("onlineHideIp")}`);
    this.privacyNotice = el("p", { class: "lobby-privacy" }, t("onlinePrivacyNotice"));

    // --- header: title (changes per screen), messages ------------------------
    this.titleEl = el("div", { class: "menu-title", id: "lobby-title", tabindex: "-1" }, t("onlineLobby"));
    this.errorEl = el("div", { class: "lobby-error", role: "alert" });
    this.noticeEl = el("div", { class: "lobby-notice", role: "status", "aria-live": "polite" });
    this.titles = { main: "onlineLobby", myGames: "onlineMyGames", createGame: "onlineHostGame", invite: "onlineInviteSection" };

    // --- main screen ---------------------------------------------------------
    this.statusEl = el("div", { class: "lobby-status", role: "status", "aria-live": "polite" });
    this.retryButton = el("button", {
      class: "lobby-retry", id: "lobby-retry", type: "button", hidden: true, onclick: () => this.actions.onRetry()
    }, t("onlineRetry"));
    const statusRow = el("div", { class: "lobby-status-row" }, this.statusEl, this.retryButton);
    const nameRow = el("div", { class: "setup-control lobby-player", id: "lobby-name-control" },
      el("label", { class: "submenu lobby-player-label", for: "lobby-name" }, t("onlineName")),
      this.nameInput
    );
    this.createButton = el("button", { class: "menu-item menu-action menu-primary lobby-nav", id: "lobby-create-button", type: "button", onclick: () => this.#show("createGame") }, t("onlineHostGame"));
    this.myGamesButton = el("button", { class: "menu-item menu-action menu-secondary lobby-nav", id: "lobby-my-games-button", type: "button", hidden: true, onclick: () => this.#show("myGames") }, t("onlineMyGames"));
    this.inviteButton = el("button", { class: "menu-item menu-action menu-secondary lobby-nav", id: "lobby-invite-button", type: "button", onclick: () => this.#show("invite") }, t("onlineInviteSection"));
    this.listEl = el("ul", { class: "lobby-list", id: "lobby-list", "aria-label": t("onlineOpenGames") });
    this.openSection = el("section", { class: "lobby-section", id: "lobby-open" },
      el("h4", { class: "lobby-section-title" }, t("onlineOpenGames")),
      this.listEl
    );

    // --- sub-screens ---------------------------------------------------------
    this.myGamesEl = el("ul", { class: "lobby-my-games", id: "lobby-my-games", "aria-label": t("onlineMyGames") });
    this.waitingEl = el("div", { class: "lobby-waiting", hidden: true });
    this.hostButton = el("button", { class: "menu-item menu-action start-button", id: "lobby-host", type: "button", onclick: () => this.#host() }, t("onlineHost"));
    this.joinInviteButton = el("button", { class: "menu-item menu-action start-button", id: "lobby-join-invite", type: "button", onclick: () => this.actions.onJoinInvite(this.inviteInput.value.trim()) }, t("onlineInviteJoin"));
    this.createReturnButton = back("create-game");

    const screen = (name, ...children) => el("section", {
      class: `lobby-screen lobby-screen-${name}`, id: `lobby-${name}-screen`, hidden: true, "aria-labelledby": "lobby-title"
    }, ...children);

    this.screens = {
      main: el("section", { class: "lobby-screen lobby-main", id: "lobby-main-screen", "aria-labelledby": "lobby-title" },
        statusRow,
        nameRow,
        this.createButton,
        this.openSection,
        this.myGamesButton,
        this.inviteButton,
        el("div", { class: "menu-divider" }),
        el("div", { class: "menu-footer" },
          el("button", { class: "menu-footer-button", id: "lobby-back", type: "button", onclick: () => this.actions.onBack() }, t("back"))
        ),
        this.privacyNotice,
        this.hideIpLabel
      ),
      myGames: screen("my-games", this.myGamesEl, back("my-games")),
      createGame: screen("create-game",
        row(t("playerColor"), this.color, "lobby-color"),
        row(t("ruleset"), this.ruleset, "lobby-ruleset"),
        row(t("onlineVisibility"), this.visibility, "lobby-visibility"),
        this.hostButton,
        this.waitingEl,
        this.createReturnButton
      ),
      invite: screen("invite",
        row(t("onlineInviteLabel"), this.inviteInput, "lobby-invite"),
        this.joinInviteButton,
        back("invite")
      )
    };
    this.screens.invite.classList.add("lobby-invite");
    this.screens.main.hidden = false;
    this.screen = "main";

    this.root = el(
      "div",
      { id: "lobby", class: "menu menu-main menu-lobby", role: "dialog", "aria-labelledby": "lobby-title" },
      this.titleEl,
      this.errorEl,
      this.noticeEl,
      this.screens.main,
      this.screens.myGames,
      this.screens.createGame,
      this.screens.invite
    );
    this.gameEl.appendChild(this.root);
    this.#renderMyGames();
    this.#renderListings();
  }

  #show(name) {
    this.screen = name;
    for (const [key, node] of Object.entries(this.screens)) node.hidden = key !== name;
    this.titleEl.textContent = this.#t(this.titles[name]);
    this.titleEl.focus();
  }

  #stored(key, fallback) {
    return this.storage ? this.storage.get(key, fallback) : fallback;
  }

  #store(key, value) {
    if (this.storage) this.storage.set(key, value);
  }

  hide() {
    this.#clearWaitingTimers();
    if (this.root) this.root.remove();
    this.root = null;
    this.inviteField = null;
  }

  get visible() {
    return Boolean(this.root && this.root.isConnected);
  }

  setHideIpAvailable(available) {
    this.hideIpAvailable = Boolean(available);
    if (!this.root) return;
    this.hideIpInput.disabled = !this.hideIpAvailable;
    this.hideIpLabel.hidden = !this.hideIpAvailable;
  }

  setHideIp(enabled) {
    this.hideIpEnabled = Boolean(enabled);
    if (!this.root) return;
    this.hideIpInput.checked = this.hideIpEnabled;
    this.privacyNotice.textContent = this.#t(this.hideIpEnabled ? "onlinePrivacyNoticeRelay" : "onlinePrivacyNotice");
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
    this.retryButton.hidden = state !== "failed";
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
    this.#updateWaitingActions();
    this.root.setAttribute("aria-busy", String(busy));
    this.#renderListings();
  }

  setJoining(key) {
    this.joiningKey = key;
    this.#renderListings();
  }

  setListings(listings) {
    this.listings = listings;
    this.#renderListings();
  }

  setMyGames(games) {
    this.myGames = Array.isArray(games) ? games : [];
    this.#renderMyGames();
  }

  // The server recorded a draw offer for this game: the row shows it until the game ends.
  markDrawOffered(id) {
    this.drawOffered.add(id);
    this.#renderMyGames();
  }

  #renderMyGames() {
    if (!this.root) return;
    this.myGamesButton.hidden = !this.myGames.some((game) => game.status === "playing");
    if (!this.myGames.length) {
      this.myGamesEl.replaceChildren();
      return;
    }
    const rows = this.myGames.map((game) => {
      const seatOpen = game.status === "playing" && game.seatOpen === true;
      const status = game.status === "over"
        ? this.#t("onlineGameFinished")
        : seatOpen
          ? this.#t("onlineSeatOpen")
          : game.myTurn
            ? this.#t("yourTurn")
            : this.#t("onlineWaitingOpponent");
      const rulesetBadge = game.ruleset === "british" ? "8x8" : "10x10";
      const name = seatOpen
        ? game.myName
        : game.opponentName || this.#t("onlineOpponent");
      const resumeLabel = this.#t("onlineResume");
      // An open seat can be deleted; a game with a seat taken must be finished, abandoned or drawn.
      const actions = [];
      if (game.status === "playing") {
        actions.push(el("button", {
          class: "lobby-resume",
          type: "button",
          "aria-label": `${resumeLabel}: ${name}`,
          onclick: () => this.actions.onResumeGame(game.id)
        }, resumeLabel));
      }
      if (seatOpen) {
        actions.push(el("button", {
          class: "lobby-remove-game",
          type: "button",
          "aria-label": `${this.#t("onlineRemoveGame")}: ${name}`,
          onclick: () => this.actions.onRemoveGame(game.id)
        }, this.#t("onlineRemove")));
      } else if (game.status === "playing") {
        const drawSent = this.drawOffered.has(game.id);
        actions.push(el("button", {
          class: "lobby-abandon-game",
          type: "button",
          "aria-label": `${this.#t("onlineAbandon")}: ${name}`,
          onclick: () => this.#abandonGame(game.id)
        }, this.#t("onlineAbandon")));
        actions.push(el("button", {
          class: "lobby-draw-game",
          type: "button",
          disabled: drawSent,
          "aria-label": `${this.#t("offerDraw")}: ${name}`,
          onclick: () => this.#offerDraw(game.id)
        }, drawSent ? this.#t("onlineDrawSent") : this.#t("offerDraw")));
      }
      return el(
        "li",
        { class: "lobby-my-game", "data-game-id": game.id },
        el("div", { class: "lobby-my-game-details" },
          el("strong", { class: "lobby-my-game-name" }, name),
          el("span", { class: "lobby-ruleset-badge" }, rulesetBadge),
          el("span", { class: game.myTurn ? "lobby-turn-badge lobby-turn-own" : "lobby-turn-badge" }, status)
        ),
        el("div", { class: "lobby-my-game-actions" }, ...actions)
      );
    });
    this.myGamesEl.replaceChildren(...rows);
  }

  async #abandonGame(id) {
    if (await this.actions.onAbandonGame(id) !== true) this.setError("onlineFailed");
  }

  async #offerDraw(id) {
    if (await this.actions.onProposeDraw(id) === true) this.markDrawOffered(id);
    else this.setError("onlineFailed");
  }

  #renderListings() {
    if (!this.root) return;
    const rows = this.listings.map((l) => {
      const hostColor = l.color === "black" ? "black" : "white";
      const joinerColor = hostColor === "white" ? "black" : "white";
      const joinerPlay = this.#t("onlineYouPlay", { color: this.#t(joinerColor) });
      const rulesetBadge = l.ruleset === "british" ? "8x8" : "10x10";
      const details = el(
        "div",
        { class: "lobby-game-details" },
        el("span", { class: "lobby-game-name" }, l.name),
        el("span", { class: "lobby-ruleset-badge" }, rulesetBadge),
        el("span", { class: "lobby-play-color" }, joinerPlay)
      );
      const icon = el("span", {
        class: `lobby-piece-icon lobby-piece-${hostColor}`,
        "aria-hidden": "true",
        title: this.#t(hostColor)
      });
      const joining = this.joiningKey === l.key;
      return el(
        "li",
        { class: "lobby-game", "data-key": l.key },
        el("div", { class: "lobby-game-main" }, icon, details),
        el("button", {
          class: "lobby-join",
          type: "button",
          disabled: this.busy,
          "aria-busy": joining ? "true" : null,
          "aria-label": this.#t("onlineJoinAria", { name: l.name }),
          onclick: () => this.actions.onJoin(l)
        }, joining
          ? [el("span", { class: "lobby-join-spinner", "aria-hidden": "true" }), this.#t("onlineJoiningGame")]
          : this.#t("onlineJoin"))
      );
    });
    if (!rows.length) {
      rows.push(el("li", { class: "lobby-empty" }, this.#t("onlineNoGamesAvailable")));
    }
    this.listEl.replaceChildren(...rows);
  }

  #clearWaitingTimers() {
    if (this.waitingTimeout) this.clearTimer(this.waitingTimeout);
    if (this.waitingInterval) this.clearIntervalTimer(this.waitingInterval);
    this.waitingTimeout = null;
    this.waitingInterval = null;
  }

  #updateElapsed() {
    if (!this.waitingElapsed) return;
    const elapsedSeconds = Math.max(0, Math.floor((this.now() - this.waitingStartedAt) / 1000));
    const minutes = Math.floor(elapsedSeconds / 60);
    const seconds = String(elapsedSeconds % 60).padStart(2, "0");
    this.waitingElapsed.textContent = this.#t("onlineElapsed", { time: `${minutes}:${seconds}` });
  }

  #updateWaitingActions() {
    if (!this.root) return;
    const disabled = this.busy || this.waiting;
    for (const button of [this.hostButton, this.joinInviteButton, this.retryButton]) button.disabled = disabled;
    this.createReturnButton.disabled = this.waiting;
  }

  /** Waiting for someone to join the game we host. `inviteUrl` is the link for private games. */
  setWaiting(waiting, inviteUrl = null) {
    if (!this.root) return;
    this.#clearWaitingTimers();
    this.waiting = Boolean(waiting);
    this.waitingEl.hidden = !waiting;
    this.waitingEl.replaceChildren();
    this.inviteField = null;
    this.#updateWaitingActions();
    this.waitingElapsed = null;
    this.#renderListings();
    if (!waiting) return;

    this.waitingStartedAt = this.now();
    const spinner = el("span", { class: "lobby-waiting-spinner", "aria-hidden": "true" });
    const text = el("div", { class: "lobby-waiting-text" },
      el("strong", {}, this.#t("onlineWaiting")),
      this.waitingElapsed = el("span", { class: "lobby-waiting-elapsed" })
    );
    this.waitingEl.append(el("div", { class: "lobby-waiting-card" }, spinner, text));
    this.#updateElapsed();
    this.waitingInterval = this.setIntervalTimer(() => this.#updateElapsed(), 1000);
    if (this.waitingInterval && typeof this.waitingInterval.unref === "function") this.waitingInterval.unref();
    this.waitingTimeout = this.setTimer(() => {
      this.waitingTimeout = null;
      this.clearIntervalTimer(this.waitingInterval);
      this.waitingInterval = null;
      this.actions.onWaitingTimeout?.();
    }, this.waitingTimeoutMs);
    if (this.waitingTimeout && typeof this.waitingTimeout.unref === "function") this.waitingTimeout.unref();

    if (inviteUrl) {
      const field = el("input", { class: "lobby-invite-url", type: "text", readonly: true, value: inviteUrl, "aria-label": this.#t("onlineCopyLink") });
      this.inviteField = field;
      const linkActions = el("div", { class: "lobby-waiting-actions" },
        el("button", { class: "menu-footer-button", id: "lobby-copy", type: "button", onclick: () => this.actions.onCopy(inviteUrl) }, this.#t("onlineCopyLink")),
        this.canShare
          ? el("button", { class: "menu-footer-button", id: "lobby-share", type: "button", onclick: () => this.actions.onShare(inviteUrl) }, this.#t("onlineShare"))
          : null
      );
      this.waitingEl.append(field, linkActions);
    }
    this.waitingEl.append(el("button", { class: "menu-footer-button lobby-waiting-cancel", id: "lobby-cancel", type: "button", onclick: () => this.actions.onCancelHost() }, this.#t("onlineCancel")));
  }
}