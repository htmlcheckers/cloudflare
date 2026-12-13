# UI improvement proposals

The game is in good shape structurally: the view is separated from the logic, the lobby flow is clear, and the visual tests exist. The biggest gains are in accessibility, in move feedback, and in untangling the layout CSS.

## Quick wins (small changes, visible impact)

1. **Low-contrast turn message.** `#messages` uses `rgb(156,92,45)` on `#333`, which is roughly 2.3:1 and fails WCAG AA (4.5:1). Since this is the main "whose turn is it" cue, use something like `#f0d7b6`.
2. **Blank status while the computer thinks.** `refreshTurn()` sets `""` when it's the opponent's turn. Show "Computer is thinking…" (and the opponent's name online) so the player knows nothing is frozen.
3. **Rules "Back" is a `div`.** In `menu.js`, `rules()` creates `el("div", { id: "rules-back", type: "button" … })`. It isn't keyboard-focusable, so make it a `<button>` like the results one. Also, the `id="options"` and `id="results"` headings duplicate the ids of the menu buttons, so give the titles their own ids.
4. **French register slip.** `chatForget: "Oublie-moi"` is informal while the rest of the UI uses *vous*. Change it to "Oubliez-moi".
5. **Duplicate `@keyframes lobby-status-pulse`** in `online.css` (defined twice, along with the same reduced-motion block).
6. **Small text.** Lobby status and privacy text is 11px, some at `opacity: .75`. For an audience that may include older or disabled players, set a 13–14px floor.
7. **Game-over overlay.** It has `cursor: pointer` but no click handler, no Escape key handling and no focus trap, despite `aria-modal="true"`. Either wire these up or remove the pointer cursor.

## Medium effort

1. **Move animation.** `BoardView.render()` replaces pieces, so moves and captures teleport. A small FLIP-style slide (from→to) and a fade on captured pieces would make the game feel much more alive, especially for the computer's reply. Respect `prefers-reduced-motion`.
2. **Keyboard and screen-reader play.** The board is plain divs. Add roving `tabindex` on movable pieces, arrow-key navigation, Enter/Space to select and confirm, and `aria-label`s such as "White man, square 32". Announce moves through the existing `aria-live` region. `body { touch-action: none }` also blocks pinch-zoom, which is an accessibility problem. Limit it to `#game`.
3. **Unread indicator on the chat toggle.** On small screens the chat is closed by default, so the companion can speak without the player noticing. A dot or badge on `#chat-toggle` would fix that.
4. **Surface "Continue" on the main menu.** `hasContinue` and `onContinue` exist in `Menu`, but the main menu only has Continue nested under *Against computer*. A returning player probably wants one tap to resume.
5. **Replace "Restart = page reload."** `restart()` calls `location.reload()`, which flashes the whole page and loses transient state. Resetting the session and returning to the menu would feel smoother.
6. **Optional helpers for the target audience:** an undo of the last move (vs. computer, easy mode), a "show hint" button using `chooseMove`, and quick-reply chips in the chat for people who find typing hard.

## Larger refactor: board sizing and layout CSS

Square size is currently set in three places:

- inline `style.width` from `BoardView.buildGrid` (`max(24px, 8vmin)`)
- vmin rules in `style.css`
- `--fit-square-size` overrides with `!important` in `online.css`, repeated across many overlapping media queries

That is why so many `!important`s and near-duplicate blocks exist, and why changes in one breakpoint break another. Proposal:

- one `--square` custom variable on `#game`, computed once, e.g. `min((100dvw - chrome) / N, (100dvh - chrome) / N)`
- remove the inline width from JS
- use container queries or a single layout class (`chat-open`, `has-opponent-bar`) instead of stacked media queries

The four floating round buttons (sound, fullscreen, menu cog, chat) are positioned with magic offsets (`5vh + 52px`, `+104px`, `+156px`, plus a separate mobile set). A single toolbar container with flex gap would remove that duplication and the overlap risk on short screens.

On narrow phones the opponent bar collapses into three stacked rows (≤540px), eating vertical space the board needs. A one-line compact variant (dot + name + turn) with the actions menu on the right would work better.

## Visual and theming

- Add a high-contrast or large-pieces option under Options, and avoid relying on colour alone for forced-capture hints (currently just a `brightness/saturate` filter). A ring or pulse would be clearer.
- The UI says "White/Black" while the piece art and fallback colours look red and green. Make sure the labels match what players actually see.
- The rules screen would benefit from two small diagrams (a simple move and a jump) instead of text only.

## Testing gap

`visual.spec.js` notes that the game-over dialog and opponent bar aren't covered. Exposing a debug handle (`window.__app` behind a flag) would let you snapshot those and the new animations.

## Suggested order

1. Quick wins
2. Unified `--square` sizing (unblocks the rest)
3. Move animation and keyboard/screen-reader support
4. Chat unread indicator, main-menu Continue, optional helpers
