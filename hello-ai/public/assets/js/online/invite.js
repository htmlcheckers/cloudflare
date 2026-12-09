// Invite links: parsing a pasted or opened `#join=` value, mapping errors to locale keys,
// and keeping a pending invite in sessionStorage across a reload.
import { parseHash } from "../services/game-url.js";

const PENDING_INVITE_KEY = "pendingInvite";

export function inviteFrom(text) {
  const at = text.indexOf("#join=");
  return decodeURIComponent(at >= 0 ? text.slice(at + 6) : text);
}

export function parseJoinRoute(text) {
  const value = inviteFrom(String(text || ""));
  const route = parseHash(`#join=${value}`);
  return route && route.kind === "join"
    ? route
    : { kind: "join", version: 1, raw: value };
}

export function inviteErrorKey(error) {
  if (!error) return "onlineGameTaken";
  if (error.message === "game-in-progress") return "onlineGameInProgress";
  if (error.message === "bad-invite") return "onlineInviteExpired";
  if (error.code === "taken") return "onlineGameTaken";
  if (error.code === "expired" || error.status === 410) return "onlineInviteExpired";
  if (error.code === "closed" || error.code === "forbidden") return "onlineInviteExpired";
  if (error.kind === "transient" || error.status === 408 || error.status === 429 || error.status >= 500) {
    return "onlineInviteRetrying";
  }
  if (error.code === "bad-invite" || error.code === "not-found" || error.status === 404) return "onlineInviteExpired";
  return "onlineInviteRetrying";
}

export function createPendingInviteStore(doc) {
  const session = () => (doc && doc.defaultView ? doc.defaultView.sessionStorage : null);
  return {
    save(raw) {
      try {
        session()?.setItem(PENDING_INVITE_KEY, raw);
      } catch {}
    },
    read() {
      try {
        return session()?.getItem(PENDING_INVITE_KEY) || null;
      } catch {
        return null;
      }
    },
    clear() {
      try {
        session()?.removeItem(PENDING_INVITE_KEY);
      } catch {}
    }
  };
}

export function clearInviteHash(locationRef, historyRef) {
  if (!locationRef) return;
  if (historyRef && typeof historyRef.replaceState === "function") {
    historyRef.replaceState(null, "", `${locationRef.pathname || "/"}${locationRef.search || ""}`);
  } else {
    locationRef.hash = "";
  }
}
