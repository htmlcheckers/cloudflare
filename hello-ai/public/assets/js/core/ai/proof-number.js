import { applyStep } from "../replay.js";
import { lookupOneVsOne } from "./tablebase.js";

const INFINITY = 1_000_000_000;
const PROOF_NODE_LIMIT = 600;

function candidates(engine, state) {
  const result = [];
  engine.getAllLegalMoves(state, state.turn).forEach((moves, from) => {
    moves.forEach((move) => result.push({ from, ...move }));
  });
  return result;
}

function key(state) {
  return `${state.toNotation()}|${state.continuationSquare ?? "-"}|${state.pendingCaptures.join(",")}`;
}

function terminalForRoot(state, rootColor) {
  const material = state.getMaterial();
  const rootCount = material[rootColor].men + material[rootColor].kings;
  const opponentColor = rootColor === "white" ? "black" : "white";
  const opponentCount = material[opponentColor].men + material[opponentColor].kings;
  if (rootCount === 0) return false;
  if (opponentCount === 0) return true;
  return null;
}

/** Prove a forced win in low-material positions; null means search was inconclusive. */
export function findProvenWinningMove(engine, state, nodeLimit = PROOF_NODE_LIMIT) {
  const material = state.getMaterial();
  const pieces = Object.values(material).reduce((sum, side) => sum + side.men + side.kings, 0);
  if (pieces > 6) return null;

  const rootColor = state.turn;
  const makeNode = (position, move, parent, proven = null) => ({
    state: position,
    move,
    parent,
    children: null,
    proof: proven === true ? 0 : proven === false ? INFINITY : 1,
    disproof: proven === true ? INFINITY : proven === false ? 0 : 1
  });
  const root = makeNode(state.clone(), null, null);
  let nodeCount = 1;

  function update(node) {
    if (!node.children) return;
    const isOr = node.state.turn === rootColor;
    if (isOr) {
      node.proof = Math.min(...node.children.map((child) => child.proof));
      node.disproof = Math.min(INFINITY,
        node.children.reduce((sum, child) => sum + child.disproof, 0));
    } else {
      node.proof = Math.min(INFINITY,
        node.children.reduce((sum, child) => sum + child.proof, 0));
      node.disproof = Math.min(...node.children.map((child) => child.disproof));
    }
  }

  function expand(node) {
    node.children = [];
    const moves = candidates(engine, node.state);
    if (moves.length === 0) {
      node.proof = node.state.turn === rootColor ? INFINITY : 0;
      node.disproof = node.state.turn === rootColor ? 0 : INFINITY;
      return;
    }

    const ancestors = new Set();
    for (let ancestor = node; ancestor; ancestor = ancestor.parent) ancestors.add(key(ancestor.state));
    for (const move of moves) {
      const childState = node.state.clone();
      const applied = applyStep(engine, childState, move);
      if (!applied.valid) continue;
      let outcome = terminalForRoot(childState, rootColor);
      if (outcome === null) {
        const tablebase = lookupOneVsOne(engine, childState);
        if (tablebase !== null) {
          const rootPerspective = childState.turn === rootColor ? tablebase : -tablebase;
          outcome = rootPerspective > 0;
        }
      }
      const repeats = ancestors.has(key(childState));
      node.children.push(makeNode(
        childState,
        move,
        node,
        outcome === null && !repeats ? null : outcome === true
      ));
      nodeCount += 1;
    }
    if (node.children.length === 0) {
      node.proof = node.state.turn === rootColor ? INFINITY : 0;
      node.disproof = node.state.turn === rootColor ? 0 : INFINITY;
    }
  }

  while (root.proof !== 0 && root.disproof !== 0 && nodeCount < nodeLimit) {
    let node = root;
    while (node.children?.length) {
      const isOr = node.state.turn === rootColor;
      node = node.children.reduce((best, child) => {
        if (!best) return child;
        const childMetric = isOr ? child.proof : child.disproof;
        const bestMetric = isOr ? best.proof : best.disproof;
        return childMetric < bestMetric ? child : best;
      }, null);
    }
    if (node.proof !== 0 && node.disproof !== 0) expand(node);
    for (let current = node.parent; current; current = current.parent) update(current);
  }

  if (root.proof !== 0) return null;
  return root.children?.find((child) => child.proof === 0)?.move || null;
}
