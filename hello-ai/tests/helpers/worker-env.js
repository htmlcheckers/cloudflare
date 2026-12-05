import { Bootstrap, handleOnline } from "../../src/online.js";
import { BootstrapClient } from "../../public/assets/js/net/bootstrap-client.js";
import { generateServerKeys, createSuite } from "../../public/assets/js/net/crypto-suite.js";

/** A Worker environment with real keys and an in-memory Durable Object namespace. */
export async function makeEnv(extra = {}) {
  const keys = await generateServerKeys();
  const objects = new Map();
  const env = {
    ALLOWED_ORIGINS: "*",
    SESSION_SECRET: "test-secret-" + Math.random(),
    CERT_SIGNING_KEY: JSON.stringify(keys.privateJwk),
    CERT_PUBLIC_KEY: JSON.stringify(keys.publicJwk),
    TURN_KEY_ID: "key1",
    TURN_KEY_API_TOKEN: "tok",
    BOOTSTRAP: {
      idFromName: (name) => name,
      get: (id) => {
        if (!objects.has(id)) objects.set(id, new Bootstrap({}, env));
        const object = objects.get(id);
        return { fetch: (request) => object.fetch(request) };
      }
    },
    ...extra
  };
  return { env, keys, objects };
}

let counter = 0; // unique client IPs across the whole test run (the limiter is per isolate)
export function workerFetch(env, deps = {}) {
  return (url, init = {}) => {
    const n = ++counter;
    const headers = { "CF-Connecting-IP": `10.${Math.floor(n / 65000)}.${Math.floor((n % 65000) / 250)}.${n % 250}`, ...(init.headers || {}) };
    return handleOnline(new Request(`https://game.test${url}`, { ...init, headers }), env, deps);
  };
}

export function clientFor(env, keys, deps = {}) {
  const client = new BootstrapClient({ fetchImpl: workerFetch(env, deps) });
  const suite = createSuite({ serverPublicJwk: keys.publicJwk });
  return { client, suite };
}
