const SAFE_TOKEN = /^[A-Za-z0-9_-]+$/;

function decodeSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

/**
 * Parse a location hash into a structured route or null.
 * Supported:
 *   #game=<id>
 *   #game=<id>.<seatSecret>
 *   #join=<id>.<inviteSecret>   (v2 room invite)
 *   #join=<cert>~<id>~<secret>  (v1 legacy mesh invite)
 */
export function parseHash(hash) {
  if (typeof hash !== "string" || !hash) return null;
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body) return null;

  if (body.startsWith("game=")) {
    const raw = decodeSafe(body.slice(5));
    if (!raw) return null;
    const dot = raw.indexOf(".");
    if (dot < 0) {
      return SAFE_TOKEN.test(raw) ? { kind: "game", id: raw, secret: null } : null;
    }
    const id = raw.slice(0, dot);
    const secret = raw.slice(dot + 1);
    if (!SAFE_TOKEN.test(id) || !SAFE_TOKEN.test(secret)) return null;
    return { kind: "game", id, secret };
  }

  if (body.startsWith("join=")) {
    const raw = decodeSafe(body.slice(5));
    if (!raw) return null;
    if (!raw.includes("~")) {
      const dot = raw.indexOf(".");
      if (dot > 0) {
        const id = raw.slice(0, dot);
        const secret = raw.slice(dot + 1);
        if (SAFE_TOKEN.test(id) && SAFE_TOKEN.test(secret)) {
          return { kind: "join", version: 2, id, secret, raw };
        }
      }
    }
    return { kind: "join", version: 1, raw };
  }

  return null;
}

/** Format a route object back into a `#...` hash string. */
export function formatHash(route) {
  if (!route || typeof route !== "object") return "";
  if (route.kind === "game" && typeof route.id === "string" && SAFE_TOKEN.test(route.id)) {
    if (typeof route.secret === "string" && SAFE_TOKEN.test(route.secret)) {
      return `#game=${route.id}.${route.secret}`;
    }
    return `#game=${route.id}`;
  }
  if (route.kind === "join") {
    if (
      typeof route.id === "string" &&
      SAFE_TOKEN.test(route.id) &&
      typeof route.secret === "string" &&
      SAFE_TOKEN.test(route.secret)
    ) {
      return `#join=${route.id}.${route.secret}`;
    }
    if (typeof route.raw === "string" && route.raw) {
      return `#join=${encodeURIComponent(route.raw)}`;
    }
  }
  return "";
}

export function buildResumeUrl({ id, secret } = {}, locationRef = globalThis.location) {
  const hash = formatHash({ kind: "game", id, secret });
  if (!hash) return "";
  const origin = (locationRef && locationRef.origin) || "";
  const pathname = (locationRef && locationRef.pathname) || "/";
  return `${origin}${pathname}${hash}`;
}

export function setGameHash(id, { locationRef = globalThis.location, historyRef = null } = {}) {
  const hash = formatHash({ kind: "game", id });
  if (!hash || !locationRef) return;
  if (historyRef && typeof historyRef.replaceState === "function") {
    const base = `${locationRef.pathname || "/"}${locationRef.search || ""}`;
    historyRef.replaceState(null, "", `${base}${hash}`);
  } else {
    locationRef.hash = hash;
  }
}

export function clearGameHash({ locationRef = globalThis.location, historyRef = null } = {}) {
  if (!locationRef) return;
  const parsed = parseHash(locationRef.hash);
  if (!parsed || parsed.kind !== "game") return;
  if (historyRef && typeof historyRef.replaceState === "function") {
    const base = `${locationRef.pathname || "/"}${locationRef.search || ""}`;
    historyRef.replaceState(null, "", base);
  } else {
    locationRef.hash = "";
  }
}
