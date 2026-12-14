import { getBoardSize } from "../core/rulesets.js";

const MOVE_MS = 180;
const CAPTURE_MS = 200;

const DEFAULT_LABELS = {
  piece: ({ color, king, square }) => `${color === "black" ? "Black" : "White"} ${king ? "king" : "piece"}, square ${square}`,
  target: (square) => `Move to square ${square}`
};

/**
 * Pure view of the board. It renders a GameState and turns clicks / drags / keys into
 * move *intents* ({from, to}); it knows nothing about turns, rules or the AI.
 *
 * DOM contract (unchanged, so the existing CSS keeps working):
 *   #game > .square.(black|white)#<index>[occupied]  >  .piece.piece-<color>[.<color>-king]
 *   state classes: .moving .possible .highlight .dragging .drop-target, .drag-preview
 *   .piece-ghost: a captured piece fading out (not part of the state, ignored by lookups)
 */
export class BoardView {
  /**
   * @param {{root: HTMLElement, getMovesFrom: (square:number)=>Array<{to:number,captures:number[]}>,
   *          onMove: (from:number, to:number)=>void, labels?: {piece: Function, target: Function}}} options
   */
  constructor({ root, getMovesFrom, onMove, labels = {} }) {
    this.root = root;
    this.getMovesFrom = getMovesFrom;
    this.onMove = onMove;
    this.labels = { ...DEFAULT_LABELS, ...labels };
    this.squares = [];
    this.movable = new Set();
    this.forced = new Set();
    this.targets = new Set();
    this.cursor = null;
    this.selected = null;
    this.suppressClickUntil = 0;
    this.skipSlide = false;
    this.drag = null;
    this.orientation = "white";

    this.liveEl = globalThis.document.createElement("div");
    this.liveEl.className = "sr-only";
    this.liveEl.setAttribute("role", "status");
    this.liveEl.setAttribute("aria-live", "polite");
    root.appendChild(this.liveEl);

    root.addEventListener("click", (event) => this.#onClick(event));
    root.addEventListener("pointerdown", (event) => this.#onPointerDown(event));
    root.addEventListener("pointermove", (event) => this.#onPointerMove(event));
    root.addEventListener("pointerup", (event) => this.#onPointerUp(event));
    root.addEventListener("pointercancel", () => this.#cancelDrag());
    root.addEventListener("dragstart", (event) => event.preventDefault());
    root.addEventListener("keydown", (event) => this.#onKeyDown(event));
    root.addEventListener("focusin", (event) => this.#onFocusIn(event));
  }

  // --- building & rendering ----------------------------------------------

  buildGrid(ruleset) {
    const boardSize = getBoardSize(ruleset);
    this.#cancelDrag();
    this.selected = null;
    this.targets = new Set();
    this.cursor = null;
    this.root.dataset.boardSize = String(boardSize);
    this.root.querySelectorAll(".square").forEach((square) => square.remove());
    this.root.style.gridTemplateColumns = `repeat(${boardSize}, auto)`;
    const squareSize = boardSize === 10 ? "8vmin" : "10vmin";
    this.squares = [];
    let color = "white";
    for (let i = 0; i < boardSize * boardSize; i++) {
      color = color === "black" ? "white" : "black";
      if (i % boardSize === 0) color = color === "black" ? "white" : "black"; // invert on each new row
      const square = globalThis.document.createElement("div");
      square.className = `square ${color}`;
      square.style.width = `max(24px, ${squareSize})`;
      square.id = String(i);
      square.tabIndex = -1; // focusable from script (keyboard cursor), never a Tab stop by itself
      square.setAttribute("occupied", "false");
      this.root.appendChild(square);
      this.squares.push(square);
    }
    this.movable = new Set();
    this.forced = new Set();
    this.#applyOrder();
  }

  setOrientation(color) {
    this.orientation = color === "black" ? "black" : "white";
    this.root.classList.remove("player-white", "player-black");
    this.root.classList.add(`player-${this.orientation}`);
    this.#applyOrder();
  }

  /** The player's pieces are always at the bottom: with Black the grid is laid out in reverse. */
  #applyOrder() {
    const last = this.squares.length - 1;
    this.squares.forEach((square, index) => {
      square.style.order = String(this.orientation === "black" ? last - index : index);
    });
  }

  /**
   * Make the DOM match a GameState (pieces only; other square children are left alone).
   * With `move`, the moving piece slides from its old square and captured pieces fade out.
   */
  render(state, move = null) {
    const motion = this.#captureMotion(move);
    this.clearSelection();
    state.squares.forEach((piece, index) => {
      const square = this.squares[index];
      if (!square) return;
      let element = this.#pieceElement(square);
      if (!piece) {
        if (element) element.remove();
        square.setAttribute("occupied", "false");
        return;
      }
      if (element && !element.classList.contains(`piece-${piece.color}`)) {
        element.remove();
        element = null;
      }
      if (!element) {
        element = globalThis.document.createElement("div");
        element.className = `piece piece-${piece.color}`;
        element.id = String((piece.color === "black" ? 100 : 200) + index);
        element.draggable = false;
        square.appendChild(element);
      }
      element.classList.remove("white-king", "black-king");
      if (piece.king) element.classList.add(`${piece.color}-king`);
      square.setAttribute("occupied", "true");
    });
    this.#applyHighlights();
    this.#applyAccessibility();
    this.#animate(motion);
  }

  /** Which pieces the player may pick up, and which of them are forced to capture. */
  setInteractive({ movable = [], forced = [] } = {}) {
    this.movable = new Set(movable);
    this.forced = new Set(forced);
    this.clearSelection();
    this.#applyHighlights();
  }

  clearSelection() {
    this.root.querySelectorAll(".moving, .possible").forEach((node) => {
      node.classList.remove("moving", "possible");
    });
    this.selected = null;
    this.targets = new Set();
    this.#applyAccessibility();
  }

  select(from) {
    this.clearSelection();
    const moves = this.getMovesFrom(from);
    const element = this.squares[from] && this.#pieceElement(this.squares[from]);
    if (!element || moves.length === 0) return false;
    element.classList.add("moving");
    moves.forEach((move) => this.squares[move.to].classList.add("possible"));
    this.selected = from;
    this.targets = new Set(moves.map((move) => move.to));
    this.#applyAccessibility();
    return true;
  }

  /** Marks a suggested move (from, to) with a ring; replaces any earlier hint. */
  showHint(from, to) {
    this.clearHint();
    this.squares[from]?.classList.add("hint-from");
    this.squares[to]?.classList.add("hint-to");
  }

  clearHint() {
    this.root.querySelectorAll(".hint-from, .hint-to").forEach((node) => {
      node.classList.remove("hint-from", "hint-to");
    });
  }

  /** Announce a move to assistive technology (the board's own live region). */
  announce(text) {
    this.liveEl.textContent = text || "";
  }

  #pieceElement(square) {
    return [...square.children].find(
      (child) => child.classList.contains("piece") && !child.classList.contains("piece-ghost")
    ) || null;
  }

  #applyHighlights() {
    this.root.querySelectorAll(".piece.highlight").forEach((node) => node.classList.remove("highlight"));
    if (!this.highlightForced) return;
    this.forced.forEach((index) => {
      const element = this.squares[index] && this.#pieceElement(this.squares[index]);
      if (element) element.classList.add("highlight");
    });
  }

  get highlightForced() {
    return this._highlightForced !== false;
  }

  set highlightForced(value) {
    this._highlightForced = Boolean(value);
    this.#applyHighlights();
  }

  #squareOf(pieceElement) {
    return Number(pieceElement.parentElement.id);
  }

  /** Labels, roles and the roving tab stop for pieces and move targets. */
  #applyAccessibility() {
    if (!this.movable.has(this.cursor)) {
      this.cursor = [...this.movable].sort((a, b) => a - b)[0] ?? null;
    }
    this.squares.forEach((square, index) => {
      const piece = this.#pieceElement(square);
      if (piece) {
        const color = piece.classList.contains("piece-black") ? "black" : "white";
        const king = piece.classList.contains(`${color}-king`);
        piece.setAttribute("aria-label", this.labels.piece({ color, king, square: index }));
        if (this.movable.has(index)) {
          piece.setAttribute("role", "button");
          piece.tabIndex = index === this.cursor ? 0 : -1;
          piece.setAttribute("aria-pressed", String(this.selected === index));
        } else {
          piece.setAttribute("role", "img");
          piece.removeAttribute("tabindex");
          piece.removeAttribute("aria-pressed");
        }
      }
      if (this.targets.has(index)) {
        square.setAttribute("role", "button");
        square.setAttribute("aria-label", this.labels.target(index));
      } else {
        square.removeAttribute("role");
        square.removeAttribute("aria-label");
      }
    });
  }

  // --- animation ----------------------------------------------------------

  /** Snapshot what a move will animate. Must run before render() removes the pieces. */
  #captureMotion(move) {
    if (!move || typeof this.root.animate !== "function" || this.#reducedMotion()) return null;
    const fromSquare = this.squares[move.from];
    const mover = fromSquare && this.#pieceElement(fromSquare);
    const start = mover && !this.skipSlide ? mover.getBoundingClientRect() : null;
    const ghosts = (move.captures || []).map((index) => {
      const square = this.squares[index];
      const element = square && this.#pieceElement(square);
      if (!element) return null;
      const ghost = element.cloneNode(true);
      ghost.removeAttribute("id");
      ghost.classList.remove("moving", "dragging", "highlight");
      ghost.classList.add("piece-ghost");
      ghost.style.pointerEvents = "none";
      square.appendChild(ghost);
      return ghost;
    }).filter(Boolean);
    return { start, to: move.to, ghosts };
  }

  #animate(motion) {
    if (!motion) return;
    const piece = this.#pieceElement(this.squares[motion.to]);
    if (motion.start && piece) {
      const end = piece.getBoundingClientRect();
      const dx = motion.start.left - end.left;
      const dy = motion.start.top - end.top;
      if (dx || dy) {
        const square = piece.parentElement;
        square.style.zIndex = "5"; // stay above neighbouring squares while sliding
        const slide = piece.animate(
          [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
          { duration: MOVE_MS, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
        );
        const reset = () => { square.style.zIndex = ""; };
        slide.onfinish = reset;
        slide.oncancel = reset;
      }
    }
    motion.ghosts.forEach((ghost) => {
      const fade = ghost.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: CAPTURE_MS, delay: 120, easing: "ease-out", fill: "both" }
      );
      const remove = () => ghost.remove();
      fade.onfinish = remove;
      fade.oncancel = remove;
    });
  }

  #reducedMotion() {
    return Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  }

  /** Plays a move; a drop that already shows the piece on its target skips the slide. */
  #move(from, to, { slide = true } = {}) {
    this.skipSlide = !slide;
    try {
      this.onMove(from, to);
    } finally {
      this.skipSlide = false;
    }
  }

  // --- keyboard -----------------------------------------------------------

  #indexOf(node) {
    const square = node && node.closest ? node.closest(".square") : null;
    return square && this.root.contains(square) ? Number(square.id) : null;
  }

  #onFocusIn(event) {
    const index = this.#indexOf(event.target);
    if (index !== null && this.movable.has(index) && index !== this.cursor) {
      this.cursor = index;
      this.#applyAccessibility();
    }
  }

  #onKeyDown(event) {
    const index = this.#indexOf(event.target);
    if (index === null) return;
    const key = event.key;
    if (key === "Escape") {
      if (this.selected === null) return;
      event.preventDefault();
      const from = this.selected;
      this.clearSelection();
      this.#focusSquare(from);
      return;
    }
    if (key.startsWith("Arrow")) {
      const candidates = this.selected !== null ? [...this.targets] : [...this.movable];
      const next = this.#neighbour(index, key, candidates);
      if (next !== null) {
        event.preventDefault();
        this.#focusSquare(next);
      }
      return;
    }
    if (key === "Enter" || key === " ") {
      event.preventDefault();
      if (this.selected !== null && this.targets.has(index)) {
        const from = this.selected;
        this.clearSelection();
        this.#move(from, index);
        this.#focusSquare(index);
        return;
      }
      if (this.movable.has(index)) {
        if (this.selected === index) {
          this.clearSelection();
          return;
        }
        if (this.select(index)) this.#focusSquare([...this.targets].sort((a, b) => a - b)[0]);
      }
    }
  }

  #focusSquare(index) {
    if (index === undefined || index === null) return;
    const square = this.squares[index];
    if (!square) return;
    const piece = this.#pieceElement(square);
    const node = piece && this.movable.has(index) ? piece : square;
    node.focus();
  }

  /** Nearest candidate strictly in the arrow's direction, measured on the visual grid. */
  #neighbour(from, key, candidates) {
    const total = this.squares.length;
    const size = Math.round(Math.sqrt(total));
    const visual = (index) => (this.orientation === "black" ? total - 1 - index : index);
    const origin = { row: Math.floor(visual(from) / size), col: visual(from) % size };
    const [dRow, dCol] = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[key] || [0, 0];
    if (!dRow && !dCol) return null;
    let best = null;
    let bestScore = Infinity;
    candidates.forEach((index) => {
      if (index === from) return;
      const row = Math.floor(visual(index) / size) - origin.row;
      const col = (visual(index) % size) - origin.col;
      const along = row * dRow + col * dCol;
      if (along <= 0) return;
      const across = Math.abs(row * dCol) + Math.abs(col * dRow);
      const score = along + across * 2;
      if (score < bestScore) {
        best = index;
        bestScore = score;
      }
    });
    return best;
  }

  // --- click -------------------------------------------------------------

  #onClick(event) {
    if (performance.now() < this.suppressClickUntil) return;
    const target = event.target;
    const pieceElement = target.closest && target.closest(".piece");
    if (pieceElement && this.root.contains(pieceElement)) {
      const square = this.#squareOf(pieceElement);
      if (this.movable.has(square)) this.select(square);
      else this.clearSelection();
      return;
    }
    const squareElement = target.closest && target.closest(".square");
    if (squareElement && squareElement.classList.contains("possible") && this.selected != null) {
      const from = this.selected;
      this.clearSelection();
      this.#move(from, Number(squareElement.id));
    }
  }

  // --- drag & drop (pointer events, delegated) ----------------------------

  #findDropTarget(x, y) {
    let closest = null;
    let closestDistance = Infinity;
    this.root.querySelectorAll(".possible").forEach((square) => {
      const rect = square.getBoundingClientRect();
      const distance = Math.hypot(x - (rect.left + rect.width / 2), y - (rect.top + rect.height / 2));
      if (distance <= Math.min(rect.width, rect.height) * 0.75 && distance < closestDistance) {
        closest = square;
        closestDistance = distance;
      }
    });
    return closest;
  }

  #setDropTarget(square) {
    if (this.drag.target === square) return;
    if (this.drag.target) this.drag.target.classList.remove("drop-target");
    this.drag.target = square;
    if (square) square.classList.add("drop-target");
  }

  #onPointerDown(event) {
    const pieceElement = event.target.closest && event.target.closest(".piece");
    if (!pieceElement || event.button !== 0) return;
    const from = this.#squareOf(pieceElement);
    if (!this.movable.has(from)) return;
    event.preventDefault();
    const rect = pieceElement.getBoundingClientRect();
    this.drag = {
      pieceElement,
      from,
      pointerId: event.pointerId,
      started: false,
      startX: event.clientX,
      startY: event.clientY,
      grabX: event.clientX - rect.left,
      grabY: event.clientY - rect.top,
      preview: null,
      target: null
    };
    pieceElement.setPointerCapture(event.pointerId);
  }

  #onPointerMove(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    if (!drag.started && distance > 6) {
      drag.started = true;
      this.select(drag.from);
      drag.pieceElement.classList.add("dragging");
      const rect = drag.pieceElement.getBoundingClientRect();
      drag.preview = drag.pieceElement.cloneNode(false);
      drag.preview.removeAttribute("id");
      drag.preview.classList.remove("moving", "dragging", "highlight");
      drag.preview.classList.add("drag-preview");
      drag.preview.style.width = rect.width + "px";
      drag.preview.style.height = rect.height + "px";
      globalThis.document.body.appendChild(drag.preview);
    }
    if (!drag.started) return;
    const target = this.#findDropTarget(event.clientX, event.clientY);
    this.#setDropTarget(target);
    if (target) {
      const rect = target.getBoundingClientRect();
      drag.preview.style.left = rect.left + (rect.width - drag.preview.offsetWidth) / 2 + "px";
      drag.preview.style.top = rect.top + (rect.height - drag.preview.offsetHeight) / 2 + "px";
    } else {
      drag.preview.style.left = event.clientX - drag.grabX + "px";
      drag.preview.style.top = event.clientY - drag.grabY + "px";
    }
  }

  #onPointerUp(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (drag.pieceElement.hasPointerCapture && drag.pieceElement.hasPointerCapture(event.pointerId)) {
      drag.pieceElement.releasePointerCapture(event.pointerId);
    }
    if (!drag.started) {
      this.drag = null;
      return; // a plain click: the click handler selects the piece
    }
    const snapped = this.#findDropTarget(event.clientX, event.clientY);
    const from = drag.from;
    this.#cancelDrag();

    // Ignore the synthetic click generated after a drag.
    this.suppressClickUntil = performance.now() + 100;

    const under = globalThis.document.elementFromPoint(event.clientX, event.clientY);
    let square = snapped || (under ? under.closest(".square") : null);
    if (square && !square.classList.contains("possible")) {
      // Dropped on the captured piece itself: land just behind it.
      const dropped = Number(square.id);
      const landing = this.getMovesFrom(from)
        .filter((move) => move.captures[0] === dropped)
        .sort((a, b) => Math.abs(a.to - dropped) - Math.abs(b.to - dropped))[0];
      if (landing) square = this.squares[landing.to];
    }
    if (square && square.classList.contains("possible")) {
      this.clearSelection();
      this.#move(from, Number(square.id), { slide: false });
    }
  }

  #cancelDrag() {
    const drag = this.drag;
    if (!drag) return;
    if (drag.preview) drag.preview.remove();
    if (drag.target) drag.target.classList.remove("drop-target");
    drag.pieceElement.classList.remove("dragging");
    drag.pieceElement.style.pointerEvents = "";
    this.drag = null;
  }
}
