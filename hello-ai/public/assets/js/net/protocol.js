import { isRuleset } from "../core/rulesets.js";

export const PROTOCOL_VERSION = 1;
export const MAX_CHAT_LENGTH = 280;
export const MAX_NAME_LENGTH = 20;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g;

export function stripControl(value) {
  return String(value).replace(CONTROL, "");
}

/** Display names: letters, digits, space and a few separators; never empty. */
export function sanitizeName(value, fallback = "Player") {
  if (typeof value !== "string") return fallback;
  const name = stripControl(value).replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
  return /^[\p{L}\p{N}][\p{L}\p{N} '_.-]*$/u.test(name) ? name : fallback;
}

export function sanitizeChat(value) {
  if (typeof value !== "string") return "";
  return stripControl(value).replace(/\s+/g, " ").trim().slice(0, MAX_CHAT_LENGTH);
}

/** Cheap scam/spam screen for text from strangers: links and long digit runs. */
export function isSuspiciousText(text) {
  return (
    /https?:\/\/|www\./i.test(text) ||
    /\b[\w-]+\.(?:com|net|org|io|ru|xyz|info|biz|top|me|ly)\b/i.test(text) ||
    /\d[\d .()-]{7,}\d/.test(text)
  );
}

const isInt = (v, max = 10000) => Number.isInteger(v) && v >= 0 && v < max;
const ACTIONS = new Set(["offer", "accept", "decline"]);

/** Validate and normalise a message from the opponent. Returns null when invalid. */
export function parseGameMessage(m) {
  if (!m || typeof m !== "object" || typeof m.t !== "string") return null;
  switch (m.t) {
    case "hello":
      if (m.v !== PROTOCOL_VERSION || !isRuleset(m.ruleset)) return null;
      if (m.color !== "white" && m.color !== "black") return null;
      return { t: "hello", v: m.v, name: sanitizeName(m.name), ruleset: m.ruleset, color: m.color };
    case "move":
      if (!isInt(m.from) || !isInt(m.to) || !isInt(m.rev, 1e9)) return null;
      if (m.n !== undefined && (typeof m.n !== "string" || m.n.length > 400)) return null;
      return { t: "move", from: m.from, to: m.to, rev: m.rev, n: m.n };
    case "resign":
      return { t: "resign" };
    case "draw":
    case "rematch":
      return ACTIONS.has(m.action) ? { t: m.t, action: m.action } : null;
    case "ping":
    case "pong":
      return isInt(m.n, 1e9) ? { t: m.t, n: m.n } : null;
    default:
      return null;
  }
}

export function parseChatMessage(m) {
  if (!m || m.t !== "msg" || typeof m.text !== "string") return null;
  const text = sanitizeChat(m.text);
  if (!text) return null;
  return { t: "msg", id: typeof m.id === "string" ? m.id.slice(0, 16) : "", text };
}
