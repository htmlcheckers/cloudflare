import { ONE_V_ONE_TABLEBASES } from "./endgame-tablebases.js";

const squareMaps = Object.fromEntries(Object.entries(ONE_V_ONE_TABLEBASES).map(([ruleset, table]) => {
  const size = ruleset === "british" ? 8 : 10;
  const map = new Int16Array(size * size).fill(-1);
  let ordinal = 0;
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      if ((row + column) % 2 === 1) map[row * size + column] = ordinal++;
    }
  }
  return [ruleset, { map, size: table.size, data: table.data }];
}));

/** WDL result from the side-to-move perspective, or null outside the table. */
export function lookupOneVsOne(engine, state) {
  const material = state.getMaterial();
  if (
    state.continuationSquare != null || state.pendingCaptures.length > 0 ||
    material.white.men + material.white.kings !== 1 ||
    material.black.men + material.black.kings !== 1
  ) return null;

  const whiteSquare = state.squares.findIndex((piece) => piece?.color === "white");
  const blackSquare = state.squares.findIndex((piece) => piece?.color === "black");
  const white = squareMaps[engine.ruleset].map[whiteSquare];
  const black = squareMaps[engine.ruleset].map[blackSquare];
  if (white < 0 || black < 0) return null;

  const whiteKing = Number(state.squares[whiteSquare].king);
  const blackKing = Number(state.squares[blackSquare].king);
  const turn = Number(state.turn === "black");
  const index = ((((white * squareMaps[engine.ruleset].size + black) * 2 + whiteKing) * 2 + blackKing) * 2 + turn);
  const value = squareMaps[engine.ruleset].data[index];
  return value === "W" ? 1 : value === "L" ? -1 : value === "D" ? 0 : null;
}
