const hits = new Map();
const BINDINGS = {
  session: "SESSION_RATE_LIMITER",
  api: "API_RATE_LIMITER",
  games: "API_RATE_LIMITER",
  "games-summary": "API_RATE_LIMITER",
  "games-sync": "SYNC_RATE_LIMITER",
  turn: "TURN_RATE_LIMITER",
  chat: "CHAT_RATE_LIMITER"
};

/** Use Cloudflare's configured rate-limit binding in production and a local fallback in tests/dev. */
export async function limited(request, env, bucket, perMinute, now, principalId = "") {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const keys = [`${bucket}:ip:${ip}`];
  if (principalId) keys.push(`${bucket}:token:${principalId}`);
  const bindingName = BINDINGS[bucket] || "API_RATE_LIMITER";
  const limiter = env[bindingName] || env.RATE_LIMITER;

  if (limiter && typeof limiter.limit === "function") {
    for (const key of keys) {
      const { success } = await limiter.limit({ key });
      if (!success) return true;
    }
    return false;
  }

  for (const key of keys) {
    const recent = (hits.get(key) || []).filter((timestamp) => now - timestamp < 60000);
    if (recent.length >= perMinute) return true;
    recent.push(now);
    hits.set(key, recent);
  }
  while (hits.size > 5000) hits.delete(hits.keys().next().value);
  return false;
}
