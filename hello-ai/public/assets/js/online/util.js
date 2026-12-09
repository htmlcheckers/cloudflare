// Small helpers shared by the online modules.
import { toB64u } from "../net/crypto-suite.js";

export const clock = {
  now: () => Date.now(),
  after(ms, fn) {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  }
};

export const opposite = (color) => (color === "white" ? "black" : "white");

export function randomGameId() {
  return randomToken(16);
}

export function randomSecret() {
  return randomToken(24);
}

function randomToken(size) {
  const bytes = new Uint8Array(size);
  globalThis.crypto.getRandomValues(bytes);
  return toB64u(bytes);
}
