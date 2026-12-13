import { el, icon } from "./dom.js";
import { PERSONAS } from "../chat/bot/personas.js";

/**
 * Menu screens (main / computer setup / options / rules / results / in-game).
 * Element ids and classes are the ones the existing stylesheet expects.
 */
export class Menu {
  constructor({ gameEl, session, i18n, sound, scores, presenter, getPersona = () => null, setNextPersona = () => {}, getPersonaChoice = () => "random", setPersonaChoice = () => {}, getComputerGames = () => [], onResumeComputerGame = () => {}, onRemoveComputerGame = () => {}, onRestart, onOnline, onContinue = null, hasContinue = () => false, doc = globalThis.document }) {
    this.gameEl = gameEl;
    this.session = session;
    this.i18n = i18n;
    this.sound = sound;
    this.scores = scores;
    this.getPersona = getPersona;
    this.setNextPersona = setNextPersona;
    this.getPersonaChoice = getPersonaChoice;
    this.setPersonaChoice = setPersonaChoice;
    this.getComputerGames = getComputerGames;
    this.onResumeComputerGame = onResumeComputerGame;
    this.onRemoveComputerGame = onRemoveComputerGame;
    this.presenter = presenter;
    this.onRestart = onRestart;
    this.onOnline = onOnline;
    this.onContinue = onContinue;
    this.hasContinue = hasContinue;
    this.doc = doc;
    this.isOpen = true;

    // Clicking outside an open in-game menu closes it.
    doc.addEventListener(
      "click",
      (event) => {
        if (!this.#isPlaying() || !this.isOpen) return;
        const openMenu = doc.getElementById("menu");
        if (
          !openMenu ||
          openMenu.contains(event.target) ||
          event.target.closest(".menu-hidden") ||
          event.target.closest("#sound-toggle") ||
          event.target.closest("#fullscreen-toggle")
        ) return;
        this.closeMenu();
      },
      true
    );
  }

  #isPlaying() {
    return this.session.status !== "idle";
  }

  #t(key, params) {
    return this.i18n.t(key, params);
  }

  #click(handler) {
    return () => {
      this.sound.play("menu");
      handler();
    };
  }

  #closeButton() {
    return el(
      "button",
      { id: "close-menu", type: "button", "aria-label": this.#t("back"), onclick: () => this.closeMenu() },
      icon("times")
    );
  }

  #backToMenu() {
    this.clearMenu();
    this.createMenu();
  }

  createMenu() {
    this.doc.querySelectorAll(".menu-hidden").forEach((button) => button.remove());
    const playing = this.#isPlaying();
    const menu = el("div", { id: "menu", class: playing ? "menu is-playing" : "menu menu-main" });

    if (playing) {
      menu.append(
        this.#closeButton(),
        el("div", { class: "menu-title" }, this.#t("menu")),
        el("button", { class: "menu-item menu-action", id: "rematch-game", type: "button", onclick: this.#click(() => this.#rematch()) }, this.#t("rematchGame")),
        el("button", { class: "menu-item menu-action", id: "options", type: "button", onclick: this.#click(() => this.options()) }, this.#t("options")),
        el("button", { class: "menu-item menu-action", id: "rules", type: "button", onclick: this.#click(() => this.rules()) }, this.#t("rules")),
        el("button", { class: "menu-item menu-action", id: "results", type: "button", onclick: this.#click(() => this.results()) }, this.#t("results")),
        el("button", { class: "menu-item menu-action menu-restart", id: "restart-game", type: "button", onclick: () => this.onRestart() }, this.#t("restartGame"))
      );
    } else {
      const canContinue = this.hasContinue();
      menu.append(
        el("div", { class: "menu-title" }, this.#t("playMode")),
        ...(canContinue ? [el("button", { class: "menu-item menu-action", id: "main-continue", type: "button", onclick: this.#click(() => this.onContinue && this.onContinue()) }, this.#t("onlineContinue"))] : []),
        el("button", { class: "menu-item menu-action", id: "vs-computer", type: "button", onclick: this.#click(() => this.setupComputerGame()) }, this.#t("vsComputer")),
        el("button", { class: "menu-item menu-action", id: "vs-online", type: "button", disabled: !this.onOnline, onclick: this.#click(() => this.onOnline && this.onOnline()) }, this.#t("vsOnline")),
        el("div", { class: "menu-divider" }),
        el(
          "div",
          { class: "menu-footer" },
          el("button", { class: "menu-footer-button", id: "options", type: "button", onclick: this.#click(() => this.options()) }, this.#t("options")),
          el("button", { class: "menu-footer-button", id: "rules", type: "button", onclick: this.#click(() => this.rules()) }, this.#t("rules")),
          el("button", { class: "menu-footer-button", id: "results", type: "button", onclick: this.#click(() => this.results()) }, this.#t("results"))
        )
      );
    }
    this.gameEl.appendChild(menu);
  }

  #select(id, value, choices, onChange) {
    const select = el("select", { id });
    choices.forEach(([optionValue, label]) => {
      const option = el("option", { value: optionValue, selected: optionValue === value }, label);
      select.append(option);
    });
    if (onChange) select.addEventListener("change", (event) => onChange(event.target.value));
    return select;
  }

  #setupScreen(title, ...children) {
    const menu = this.doc.getElementById("menu");
    menu.classList.remove("menu-main");
    menu.classList.add("menu-setup");
    menu.replaceChildren(el("div", { class: "menu-title" }, title), ...children);
  }

  #setupBack(handler) {
    return el("button", { class: "submenu setup-back", id: "setup-back", type: "button", onclick: this.#click(handler) }, this.#t("back"));
  }

  /** Step 1 of "Against computer": continue a saved game (greyed when none) or start a new one. */
  setupComputerGame() {
    const hasGames = this.#computerGames().length > 0;
    this.#setupScreen(
      this.#t("vsComputer"),
      el("button", { class: "menu-item menu-action", id: "continue-computer", type: "button", disabled: !hasGames, onclick: this.#click(() => this.showComputerGames()) }, this.#t("onlineContinue")),
      el("button", { class: "menu-item menu-action", id: "new-computer", type: "button", onclick: this.#click(() => this.showNewComputerGame()) }, this.#t("computerNew")),
      this.#setupBack(() => this.#backToMenu())
    );
  }

  /** Saved computer games the player can continue. */
  showComputerGames() {
    this.#setupScreen(
      this.#t("onlineContinue"),
      this.#computerGamesSection(),
      this.#setupBack(() => this.setupComputerGame())
    );
  }

  /** Step 2 of "Against computer": play as, difficulty, variant and opponent, then start. */
  showNewComputerGame() {
    const session = this.session;

    const colorSelect = this.#select(
      "player-color-select",
      session.humanColor,
      [["white", this.#t("white")], ["black", this.#t("black")]]
    );
    const difficultySelect = this.#select(
      "difficulty-select",
      session.difficulty,
      [["easy", this.#t("easy")], ["medium", this.#t("medium")], ["hard", this.#t("hard")]],
      (value) => session.configure({ difficulty: value })
    );
    const rulesetSelect = this.#select(
      "ruleset-select",
      session.ruleset,
      [["international", this.#t("internationalDraughts")], ["british", this.#t("britishDraughts")]],
      (value) => session.configure({ ruleset: value })
    );
    const personaSelect = this.#select(
      "persona-select",
      this.getPersonaChoice(),
      [["random", this.#t("randomPersona")], ...PERSONAS.map((persona) => [
        persona.firstName,
        `${persona.firstName} — ${persona.city}, ${persona.country}`
      ])],
      (value) => this.setPersonaChoice(value)
    );

    const startGameButton = el(
      "button",
      {
        class: "menu-item menu-action start-button computer-start-game",
        id: "start-computer",
        type: "button",
        onclick: this.#click(() => {
          session.configure({ humanColor: colorSelect.value });
          session.start();
          this.isOpen = false;
          this.hiddenMenu();
        })
      },
      this.#t("startGame")
    );
    this.#setupScreen(
      this.#t("computerSettings"),
      el("div", { class: "setup-control", id: "player-color-control" }, el("label", { class: "submenu", for: "player-color-select" }, this.#t("playerColor")), colorSelect),
      el("div", { class: "setup-control", id: "difficulty-control" }, el("label", { class: "submenu", for: "difficulty-select" }, this.#t("difficulty")), difficultySelect),
      el("div", { class: "setup-control", id: "ruleset-control" }, el("label", { class: "submenu", for: "ruleset-select" }, this.#t("ruleset")), rulesetSelect),
      el("div", { class: "setup-control", id: "persona-control" }, el("label", { class: "submenu", for: "persona-select" }, this.#t("playAgainst")), personaSelect),
      startGameButton,
      this.#setupBack(() => this.setupComputerGame())
    );
  }

  #computerGames() {
    return this.getComputerGames().filter((game) => game && game.opponentKind === "computer");
  }

  #computerGamesSection() {
    const games = this.#computerGames();
    const rows = games.length
      ? games.map((game) => {
          const opponent = game.persona || this.#t("computer");
          const ruleset = game.ruleset === "british" ? "8x8" : "10x10";
          const startedAt = Number.isFinite(game.createdAt) ? new Date(game.createdAt) : null;
          const startedDate = startedAt && Number.isFinite(startedAt.getTime())
            ? new Intl.DateTimeFormat(this.i18n.language || undefined, { year: "numeric", month: "short", day: "numeric" }).format(startedAt)
            : this.#t("computerUnknownDate");
          return el("li", { class: "computer-saved-game", "data-game-id": game.id },
            el("div", { class: "computer-saved-game-info" },
              el("strong", { class: "computer-saved-game-name" }, opponent),
              el("span", { class: "computer-saved-game-meta" }, this.#t("computerGamePlayer", { name: game.myName || this.#t("player") })),
              el("span", { class: "computer-saved-game-date" }, this.#t("computerGameStarted", { date: startedDate }))
            ),
            el("div", { class: "computer-saved-game-actions" },
              el("button", { class: "submenu computer-resume", type: "button", onclick: this.#click(() => this.onResumeComputerGame(game.id)) }, this.#t("onlineResume")),
              el("button", { class: "submenu computer-remove", type: "button", onclick: this.#click(() => this.onRemoveComputerGame(game.id)) }, this.#t("onlineRemove"))
            )
          );
        })
      : [el("li", { class: "lobby-empty" }, this.#t("onlineNoSavedGames"))];
    return el("section", { class: "computer-saved-games" },
      el("h3", {}, this.#t("onlineMyGames")),
      el("ul", { class: "computer-saved-game-list" }, ...rows)
    );
  }

  closeMenu() {
    if (!this.#isPlaying()) return;
    this.sound.play("menu");
    this.hiddenMenu();
    this.isOpen = false;
  }

  /** Collapse the menu into the small cog button. */
  hiddenMenu() {
    if (!this.#isPlaying()) return;
    const smallMenu = el(
      "button",
      {
        type: "button",
        class: "menu-hidden",
        "aria-label": this.#t("menu"),
        title: this.#t("menu"),
        onclick: () => {
          this.sound.play("menu");
          if (!this.isOpen) {
            this.createMenu();
            this.isOpen = true;
          } else {
            this.hiddenMenu();
            this.isOpen = false;
          }
        }
      },
      icon("cog")
    );
    this.gameEl.appendChild(smallMenu);
    const menu = this.doc.getElementById("menu");
    if (menu) menu.remove();
  }

  options() {
    const menu = this.doc.getElementById("menu");
    menu.classList.add("menu-options");
    const checkbox = el("input", { type: "checkbox", checked: this.presenter.forcedHighlight });
    const languageSelect = this.#select(
      "language-select",
      this.i18n.language,
      [["en", "English"], ["fr", "Français"]],
      (value) => {
        this.i18n.setLanguage(value);
        this.options();
      }
    );
    menu.replaceChildren(
      this.#closeButton(),
      el("div", { class: "menu-title" }, this.#t("options")),
      el(
        "div",
        { class: "submenu", id: "highlight" },
        el("span", {}, this.#t("forcedHighlight")),
        el(
          "label",
          {
            class: "switch",
            id: "highlight-switch",
            onchange: () => {
              this.presenter.setForcedHighlight(checkbox.checked);
              this.sound.play("menu");
            }
          },
          checkbox,
          el("span", { class: "slider round" })
        )
      ),
      el("div", { id: "language-control" }, el("label", { class: "submenu", for: "language-select" }, this.#t("language")), languageSelect),
      el("button", { class: "submenu setup-back", id: "back", type: "button", onclick: this.#click(() => this.#backToMenu()) }, this.#t("back"))
    );
  }

  #rematch() {
    if (this.session.opponentKind === "remote") return; // online rematches are agreed with the opponent
    this.setNextPersona(this.getPersona());
    this.presenter.closeGameOver();
    this.doc.querySelectorAll(".menu-hidden").forEach((button) => button.remove());
    this.clearMenu();
    this.session.start();
    this.isOpen = false;
    this.hiddenMenu();
  }

  rematch() {
    this.#rematch();
  }

  rules() {
    const menu = this.doc.getElementById("menu");
    menu.classList.add("menu-rules");
    const kingText = this.session.ruleset === "international" ? "internationalKingText" : "britishKingText";
    menu.replaceChildren(
      this.#closeButton(),
      el("div", { class: "menu-item new-page", id: "rules-title" }, this.#t("rules")),
      el("p", { class: "text-g" }, this.#t("simpleMove")),
      el("p", {}, this.#t("simpleMoveText")),
      el("p", { class: "text-g" }, this.#t("jump")),
      el("p", {}, this.#t("jumpText")),
      el("p", { class: "text-g" }, this.#t("king")),
      el("p", {}, this.#t(kingText)),
      el("p", { class: "text-g" }, this.#t("endOfGame")),
      el("p", {}, this.#t("endOfGameText")),
      el(
        "button",
        { class: "submenu", id: "rules-back", type: "button", "aria-label": this.#t("back"), onclick: this.#click(() => this.#backToMenu()) },
        icon("backward")
      )
    );
  }

  results() {
    const menu = this.doc.getElementById("menu");
    menu.classList.add("menu");
    const activePersona = this.#isPlaying() ? this.getPersona() : null;
    const personaScore = activePersona
      ? this.scores.getByPersona()[activePersona.firstName] || { player: 0, computer: 0 }
      : null;
    const score = this.scores.get();
    const playerLine = el("p", { class: "submenu results-menu", id: "player-score" }, `${this.#t("player")}  ${personaScore ? Number(personaScore.player) || 0 : score.player}`);
    const computerLine = el("p", { class: "submenu results-menu", id: "computer-score" }, `${this.#t("computer")}  ${personaScore ? Number(personaScore.computer) || 0 : score.computer}`);
    menu.replaceChildren(
      this.#closeButton(),
      el("div", { class: "menu-item new-page", id: "results-title" }, activePersona ? `${this.#t("results")} — ${activePersona.firstName}` : this.#t("results")),
      playerLine,
      computerLine,
      el(
        "button",
        {
          class: "submenu results-menu",
          id: "reset-score",
          type: "button",
          onclick: this.#click(() => {
            this.scores.reset();
            playerLine.textContent = `${this.#t("player")} 0`;
            computerLine.textContent = `${this.#t("computer")} 0`;
          })
        },
        this.#t("resetScore")
      ),
      el(
        "button",
        { class: "submenu results-menu", id: "results-back", type: "button", "aria-label": this.#t("back"), onclick: this.#click(() => this.#backToMenu()) },
        icon("backward")
      )
    );
  }

  clearMenu() {
    const menu = this.doc.getElementById("menu");
    if (menu) menu.remove();
  }
}
