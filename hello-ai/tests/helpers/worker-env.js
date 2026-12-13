import { Bootstrap, GameRoom, handleOnline } from "../../src/online.js";
import { BootstrapClient } from "../../public/assets/js/net/bootstrap-client.js";
import { generateServerKeys, createSuite } from "../../public/assets/js/net/crypto-suite.js";

function memoryDoState() {
  const data = new Map();
  let alarmAt = null;
  return {
    data,
    get alarmAt() { return alarmAt; },
    storage: {
      async get(key) {
        return data.has(key) ? structuredClone(data.get(key)) : undefined;
      },
      async put(key, value) {
        data.set(key, structuredClone(value));
      },
      async delete(key) {
        return data.delete(key);
      },
      async deleteAll() {
        data.clear();
        alarmAt = null;
      },
      async setAlarm(time) {
        alarmAt = typeof time === "number" ? time : time.getTime();
      },
      async list({ prefix = "", reverse = false, limit = Infinity } = {}) {
        const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
        if (reverse) keys.reverse();
        return new Map(keys.slice(0, limit).map((key) => [key, structuredClone(data.get(key))]));
      },
      async getAlarm() {
        return alarmAt;
      },
      async deleteAlarm() {
        alarmAt = null;
      }
    },
    // No hibernated sockets in memory; the room's notifications then reach nobody.
    getWebSockets() {
      return [];
    }
  };
}

/** A Worker environment with real keys and in-memory Durable Object namespaces. */
export async function makeEnv(extra = {}) {
  const keys = await generateServerKeys();
  const objects = new Map();
  const gameRooms = new Map();
  const gameStates = new Map();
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
    GAMES: {
      idFromName: (name) => name,
      get: (id) => {
        if (!gameRooms.has(id)) {
          const state = memoryDoState();
          gameStates.set(id, state);
          gameRooms.set(id, new GameRoom(state, env));
        }
        const room = gameRooms.get(id);
        let queue = Promise.resolve();
        return {
          fetch: (request) => {
            const result = queue.then(() => room.fetch(request));
            queue = result.catch(() => {});
            return result;
          }
        };
      }
    },
    ...extra
  };
  return { env, keys, objects, gameRooms, gameStates };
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
