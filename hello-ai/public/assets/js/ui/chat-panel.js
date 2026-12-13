/** DOM side of the chat: panel, message log, input form. No bot logic here. */
const CHIP_KEYS = ["chatChipGreet", "chatChipGoodGame", "chatChipTip"];

const PRESENCE_KEYS = {
  connected: "onlineConnectionConnected",
  reconnecting: "onlineConnectionReconnecting",
  disconnected: "onlineConnectionDisconnected"
};

export class ChatPanel {
  constructor({ center, toggleButton, panel, log, personaLabel, aiBadge = null, forgetButton = null, minimizeButton = null, chips = null, form, input, sendButton, i18n, matchMedia = globalThis.matchMedia }) {
    this.center = center;
    this.toggleButton = toggleButton;
    this.panel = panel;
    this.log = log;
    this.personaLabel = personaLabel;
    this.aiBadge = aiBadge;
    this.forgetButton = forgetButton;
    this.minimizeButton = minimizeButton;
    this.chips = chips;
    this.form = form;
    this.input = input;
    this.sendButton = sendButton;
    this.i18n = i18n;
    this.active = false;
    this.pending = false;
    this.thinking = null;
    this.submitHandler = null;
    const mediaQuery = typeof matchMedia === "function"
      ? (query) => matchMedia.call(globalThis, query)
      : () => ({ matches: false, addEventListener() {} });
    this.compact = mediaQuery("(max-width: 900px), (max-height: 720px)");
    this.tallPhone = mediaQuery("(max-width: 600px) and (min-height: 800px)");
    this.stackedViewport = mediaQuery("(min-height: 650px)");
    this.mobileOverlay = mediaQuery("(max-width: 600px) and (max-height: 720px)");
    this.smallScreen = mediaQuery("(max-width: 600px)");
    this.shortScreen = mediaQuery("(max-height: 649px)");

    toggleButton.addEventListener("click", () => this.toggle());
    forgetButton?.addEventListener("click", () => this.forgetHandler?.());
    minimizeButton?.addEventListener("click", () => this.setOpen(false));
    // On small screens the chat is a sheet: a tap outside it closes it (the toggle button is excluded so it can still flip it).
    globalThis.document?.addEventListener("pointerdown", (event) => this.#closeOnOutsidePointer(event));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = this.input.value.trim();
      if (!text || this.pending || !this.submitHandler) return;
      this.submitHandler(text);
    });
    input.addEventListener("input", () => this.#updateSend());
    const updateViewport = () => {
      if (this.active) this.setOpen(this.#shouldOpenByDefault());
    };
    this.compact.addEventListener("change", updateViewport);
    this.tallPhone.addEventListener("change", updateViewport);
    this.stackedViewport.addEventListener("change", updateViewport);
    this.mobileOverlay.addEventListener("change", updateViewport);
    i18n.onChange(() => this.applyLanguage());
    this.applyLanguage();
  }

  onSubmit(handler) {
    this.submitHandler = handler;
  }

  onForget(handler) {
    this.forgetHandler = handler;
  }

  /** "Forget me" only applies to the companion bot, so online chat hides it. */
  setForgetVisible(visible) {
    if (this.forgetButton) this.forgetButton.hidden = !visible;
  }

  /** Called when a game (and therefore a conversation) starts. */
  activate() {
    this.active = true;
    this.setForgetVisible(true);
    this.center.classList.add("chat-active");
    this.toggleButton.hidden = false;
    this.setOpen(this.#shouldOpenByDefault());
  }

  /** Called when the game is abandoned: hides the chat until the next game. */
  deactivate() {
    this.active = false;
    this.setForgetVisible(false);
    this.center.classList.remove("chat-active");
    this.toggleButton.hidden = true;
    this.setOpen(false);
  }

  clear() {
    this.log.replaceChildren();
    this.thinking = null;
  }

  setPersona(name) {
    this.personaLabel.textContent = name || this.i18n.t("chatPersonaFallback");
    // The companion is a bot: always say so next to its name (REVIEW §6.4).
    if (this.aiBadge) this.aiBadge.textContent = this.i18n.t("chatAiBadge");
  }

  setPending(pending) {
    this.pending = pending;
    this.#updateSend();
    this.chips?.querySelectorAll("button").forEach((button) => { button.disabled = pending; });
  }

  /** Opponent link state in the header: "connected", "reconnecting", "disconnected", or null to hide. */
  setPresence(state) {
    this.presence = PRESENCE_KEYS[state] ? state : null;
    this.#renderPresence();
  }

  toggle() {
    if (this.active) this.setOpen(this.panel.hidden);
  }

  setOpen(open) {
    this.panel.hidden = !open;
    if (open) delete this.toggleButton.dataset.unread;
    this.center.classList.toggle("chat-open", open);
    this.toggleButton.setAttribute("aria-expanded", String(open));
    this.toggleButton.setAttribute("aria-label", this.i18n.t(open ? "chatHide" : "chatShow"));
    if (open && !this.pending) this.input.focus();
  }

  addMessage(text, author) {
    const element = globalThis.document.createElement("div");
    element.className = `chat-message chat-message-${author}`;
    if (author === "thinking") element.classList.add("chat-thinking");
    element.textContent = text;
    if (author === "computer" && this.active && this.panel.hidden) this.toggleButton.dataset.unread = "true";
    this.log.appendChild(element);
    this.log.scrollTop = this.log.scrollHeight;
    return element;
  }

  addDivider() {
    const element = globalThis.document.createElement("div");
    element.className = "chat-divider";
    element.setAttribute("role", "separator");
    element.textContent = this.i18n.t("chatNewGame");
    this.log.appendChild(element);
    this.log.scrollTop = this.log.scrollHeight;
    return element;
  }

  showThinking(show) {
    if (show && !this.thinking) {
      this.thinking = this.addMessage(this.i18n.t("chatThinking"), "thinking");
    } else if (!show && this.thinking) {
      this.thinking.remove();
      this.thinking = null;
    }
  }

  clearInput() {
    this.input.value = "";
    this.#updateSend();
  }

  restoreInput(text) {
    this.input.value = text;
    this.#updateSend();
  }

  focusIfOpen() {
    if (!this.panel.hidden) this.input.focus();
  }

  /** Quick replies: each sends its text as if typed. Rebuilt on language change. */
  #renderChips() {
    if (!this.chips) return;
    const doc = this.panel.ownerDocument;
    this.chips.replaceChildren(...CHIP_KEYS.map((key) => {
      const text = this.i18n.t(key);
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "chat-chip";
      button.textContent = text;
      button.disabled = this.pending;
      button.addEventListener("click", () => {
        if (this.pending || !this.submitHandler) return;
        this.submitHandler(text);
      });
      return button;
    }));
  }

  #shouldOpenByDefault() {
    return this.tallPhone.matches ||
      (!this.mobileOverlay.matches && (this.stackedViewport.matches || !this.compact.matches));
  }

  #closeOnOutsidePointer(event) {
    if (!this.active || this.panel.hidden || !(this.smallScreen.matches || this.shortScreen.matches)) return;
    const path = event.composedPath();
    if (path.includes(this.panel) || path.includes(this.toggleButton)) return;
    this.setOpen(false);
  }

  applyLanguage() {
    const t = (key) => this.i18n.t(key);
    this.panel.lang = this.i18n.language;
    this.panel.setAttribute("aria-label", t("chatRegionLabel"));
    const title = this.panel.querySelector(".chat-header h2");
    if (title) title.textContent = t("chatTitle");
    const label = this.panel.querySelector('label[for="chat-input"]');
    if (label) label.textContent = t("chatInputLabel");
    this.input.setAttribute("placeholder", t("chatPlaceholder"));
    this.sendButton.textContent = t("chatSend");
    this.#renderChips();
    if (this.aiBadge) this.aiBadge.textContent = t("chatAiBadge");
    if (this.forgetButton) this.forgetButton.textContent = t("chatForget");
    if (this.minimizeButton) this.minimizeButton.setAttribute("aria-label", t("chatHide"));
    this.toggleButton.setAttribute("aria-label", t(this.panel.hidden ? "chatShow" : "chatHide"));
    const thinking = this.thinking;
    if (thinking) thinking.textContent = t("chatThinking");
    this.#renderPresence();
  }

  #renderPresence() {
    const el = this.panel.querySelector("#chat-presence");
    if (!el) return;
    el.hidden = !this.presence;
    el.dataset.connection = this.presence || "";
    el.textContent = this.presence ? this.i18n.t(PRESENCE_KEYS[this.presence]) : "";
  }

  #updateSend() {
    this.sendButton.disabled = this.pending || !this.input.value.trim();
  }
}
