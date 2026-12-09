import { isRuleset } from "../core/rulesets.js";

export const PROTOCOL_VERSION = 2;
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
      if (!Number.isInteger(m.v) || m.v < 1 || !isRuleset(m.ruleset)) return null;
      if (m.color !== "white" && m.color !== "black") return null;
      if (m.caps !== undefined && (!Array.isArray(m.caps) || m.caps.length > 16 || m.caps.some((cap) => typeof cap !== "string" || cap.length > 32))) return null;
      if (m.gameId !== undefined && (typeof m.gameId !== "string" || m.gameId.length > 64)) return null;
      if (m.rev !== undefined && !isInt(m.rev, 1e9)) return null;
      if (m.notation !== undefined && (typeof m.notation !== "string" || m.notation.length > 1000)) return null;
      if (m.digest !== undefined && (typeof m.digest !== "string" || m.digest.length > 16)) return null;
      return {
        t: "hello", v: m.v, name: sanitizeName(m.name), ruleset: m.ruleset,
        color: m.color, gameId: m.gameId, rev: m.rev, notation: m.notation, digest: m.digest,
        caps: m.caps ? [...new Set(m.caps)] : []
      };
    case "move":
      if (!isInt(m.from) || !isInt(m.to) || !isInt(m.rev, 1e9)) return null;
      if (m.n !== undefined && (typeof m.n !== "string" || m.n.length > 400)) return null;
      if (m.m !== undefined && (typeof m.m !== "string" || m.m.length > 128)) return null;
      return { t: "move", from: m.from, to: m.to, rev: m.rev, n: m.n, m: m.m };
    case "ack":
      return isInt(m.rev, 1e9) ? { t: "ack", rev: m.rev } : null;
    case "sync-request":
      return isInt(m.fromRev, 1e9) ? { t: "sync-request", fromRev: m.fromRev } : null;
    case "steps":
      if (!isInt(m.fromRev, 1e9) || !Array.isArray(m.steps) || m.steps.length > 200) return null;
      if (m.more !== undefined && typeof m.more !== "boolean") return null;
      if (m.steps.some((step) => !step || !isInt(step.from) || !isInt(step.to) || (step.m !== undefined && (typeof step.m !== "string" || step.m.length > 128)))) return null;
      return { t: "steps", fromRev: m.fromRev, steps: m.steps.map((step) => ({ from: step.from, to: step.to, m: step.m })), more: m.more === true };
    case "resign":
      return { t: "resign" };
    case "draw":
      return ACTIONS.has(m.action) ? { t: m.t, action: m.action } : null;
    case "rematch":
      if (ACTIONS.has(m.action)) return { t: m.t, action: m.action };
      if (m.action === "ready") {
        if (typeof m.seatHash !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(m.seatHash)) return null;
        if (m.gameId !== undefined && (typeof m.gameId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(m.gameId))) return null;
        return { t: m.t, action: m.action, seatHash: m.seatHash, gameId: m.gameId };
      }
      if (m.action === "start" && typeof m.gameId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(m.gameId)) {
        return { t: m.t, action: m.action, gameId: m.gameId };
      }
      return null;
    case "ping":
    case "pong":
      return isInt(m.n, 1e9) ? { t: m.t, n: m.n } : null;
    default:
      return { t: "unknown" };
  }
}

export function parseChatMessage(m) {
  if (!m || m.t !== "msg" || typeof m.text !== "string") return null;
  const text = sanitizeChat(m.text);
  if (!text) return null;
  return { t: "msg", id: typeof m.id === "string" ? m.id.slice(0, 16) : "", text };
}
