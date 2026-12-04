// node scripts/gen-keys.mjs  -> prints the Worker secrets/vars for online play
import { generateServerKeys, toB64u } from "../public/assets/js/net/crypto-suite.js";

const { privateJwk, publicJwk } = await generateServerKeys();
const session = toB64u(crypto.getRandomValues(new Uint8Array(32)));
console.log("# one-time setup (keep the private key and session secret private)\n");
console.log(`echo '${JSON.stringify(privateJwk)}' | npx wrangler secret put CERT_SIGNING_KEY`);
console.log(`echo '${session}' | npx wrangler secret put SESSION_SECRET`);
console.log("npx wrangler secret put TURN_KEY_ID");
console.log("npx wrangler secret put TURN_KEY_API_TOKEN");
console.log("npx wrangler secret put TURNSTILE_SECRET   # optional in development\n");
console.log("# public, safe to put in wrangler.toml [vars]:");
console.log(`CERT_PUBLIC_KEY = '${JSON.stringify(publicJwk)}'`);
