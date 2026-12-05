#!/usr/bin/env node
// node scripts/check-turn.mjs https://your-worker.example
// Opens a throw-away session and asks /api/turn what a browser would get.
// Prints server hosts only, never credentials. Exit 0 = TURN present, 2 = STUN only, 1 = request failed.
import { createSuite } from "../public/assets/js/net/crypto-suite.js";

const base = (process.argv[2] || "").replace(/\/$/, "");
if (!base) {
  console.error("usage: node scripts/check-turn.mjs <worker-base-url>");
  process.exit(1);
}
const headers = { "Content-Type": "application/json", Origin: new URL(base).origin };
const suite = createSuite();
const identity = await suite.generateIdentity();

const session = await fetch(`${base}/api/session`, { method: "POST", headers, body: JSON.stringify({ sp: identity.sp, ap: identity.ap }) });
if (!session.ok) {
  const detail = await session.json().catch(() => ({}));
  console.error(`/api/session failed: ${session.status} ${detail.error || ""}`);
  if (detail.error === "turnstile") console.error("Turnstile is enforced; this script cannot pass it. Test from a browser instead.");
  process.exit(1);
}
const { token } = await session.json();

const res = await fetch(`${base}/api/turn`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${token}` } });
if (!res.ok) {
  console.error(`/api/turn failed: ${res.status}`);
  process.exit(1);
}
const data = await res.json();
const urls = (data.iceServers || []).flatMap((server) => [].concat(server.urls));
const turn = urls.filter((url) => /^turns?:/i.test(url));
console.log(`ice servers : ${urls.length}`);
console.log(`stun        : ${urls.filter((url) => /^stuns?:/i.test(url)).join(", ") || "none"}`);
console.log(`turn        : ${turn.join(", ") || "none"}`);
console.log(`ttl         : ${data.ttl}s${data.ttl <= 60 ? "  (short ttl means the provider failed and STUN fallback is being served)" : ""}`);
if (turn.length === 0) {
  console.error("\nNo TURN servers. Check: ICE_PROVIDER=metered, METERED_APP, and the secret METERED_API_KEY (npx wrangler secret list).");
  process.exit(2);
}
