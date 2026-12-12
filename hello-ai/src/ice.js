const STUN = { urls: "stun:stun.cloudflare.com:3478" };
const cache = new Map();

function validIceServers(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((server) => {
    if (!server || typeof server !== "object") return false;
    const urls = server.urls;
    return typeof urls === "string" || (Array.isArray(urls) && urls.length > 0 && urls.every((url) => typeof url === "string"));
  });
}

async function jsonOrThrow(response) {
  if (!response.ok) throw new Error("ICE provider request failed");
  return response.json();
}

async function fromMetered(env, fetchImpl) {
  if (!env.METERED_APP || !env.METERED_API_KEY) return [];
  const app = String(env.METERED_APP);
  if (!/^[a-z0-9-]+$/i.test(app)) return [];
  const url = new URL(`https://${app}.metered.live/api/v1/turn/credentials`);
  url.searchParams.set("apiKey", env.METERED_API_KEY);
  const list = validIceServers(await jsonOrThrow(await fetchImpl(url.toString())));
  return list.filter((server) => typeof server.username === "string" && typeof server.credential === "string");
}

async function fromCloudflare(env, fetchImpl) {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return [];
  const res = await fetchImpl(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 86400 })
    }
  );
  return validIceServers((await jsonOrThrow(res)).iceServers);
}

/** Returns safe, validated ICE configuration. Provider failures always degrade to public STUN. */
export async function getIceServers(env, { fetch: fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const provider = env.ICE_PROVIDER || "stun";
  const key = `${provider}:${env.METERED_APP || ""}:${env.METERED_API_KEY || env.TURN_KEY_ID || ""}`;
  const cached = cache.get(key);
  if (cached && cached.until > now()) return { iceServers: cached.iceServers, ttl: cached.ttl };

  let iceServers = [STUN];
  let ttl = provider === "stun" ? 3600 : 60;
  let succeeded = provider === "stun";
  try {
    let remote = [];
    if (provider === "metered") {
      remote = await fromMetered(env, fetchImpl);
      ttl = 3600;
    }
    else if (provider === "cloudflare") {
      remote = await fromCloudflare(env, fetchImpl);
      ttl = 86400;
    }
    iceServers = [STUN, ...remote.filter((server) => !(typeof server.urls === "string" && server.urls === STUN.urls))];
    succeeded = provider === "stun" || remote.length > 0;
  } catch {
    ttl = 60;
  }

  // Refresh halfway through credential TTL; fixed Metered credentials are re-fetched hourly.
  const cacheTtl = succeeded ? ttl : 60;
  cache.set(key, { iceServers, ttl: cacheTtl, until: now() + cacheTtl * 500 });
  return { iceServers, ttl: cacheTtl };
}

export const __iceTest = { clearCache: () => cache.clear() };
