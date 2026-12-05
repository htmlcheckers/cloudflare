import test from "node:test";
import assert from "node:assert/strict";
import { getIceServers, __iceTest } from "../src/ice.js";

const STUN = { urls: "stun:stun.cloudflare.com:3478" };
const TURN = { urls: "turn:relay.example:443", username: "u", credential: "p" };

test("STUN provider returns the stable public server without network access", async () => {
  __iceTest.clearCache();
  const result = await getIceServers({ ICE_PROVIDER: "stun" }, { fetch: () => assert.fail("unexpected fetch") });
  assert.deepEqual(result, { iceServers: [STUN], ttl: 3600 });
});

test("Metered provider validates and prepends public STUN, then reuses cache", async () => {
  __iceTest.clearCache();
  let calls = 0;
  const result = await getIceServers({ ICE_PROVIDER: "metered", METERED_APP: "hello", METERED_API_KEY: "private-key" }, {
    fetch: async (url) => {
      calls++;
      assert.match(url, /apiKey=private-key/);
      return { ok: true, json: async () => [TURN, { urls: 42 }, { urls: "turn:missing-auth" }] };
    },
    now: () => 1000
  });
  assert.deepEqual(result.iceServers, [STUN, TURN]);
  assert.equal((await getIceServers({ ICE_PROVIDER: "metered", METERED_APP: "hello", METERED_API_KEY: "private-key" }, { fetch: () => assert.fail("cache miss"), now: () => 1500 })).ttl, result.ttl);
  assert.equal(calls, 1);
});

test("provider failures and malformed responses return STUN without leaking errors", async () => {
  __iceTest.clearCache();
  const failed = await getIceServers({ ICE_PROVIDER: "metered", METERED_APP: "hello", METERED_API_KEY: "secret" }, {
    fetch: async () => ({ ok: false, status: 401, json: async () => ({ error: "secret" }) })
  });
  assert.deepEqual(failed.iceServers, [STUN]);
  assert.equal(JSON.stringify(failed).includes("secret"), false);
  __iceTest.clearCache();
  const malformed = await getIceServers({ ICE_PROVIDER: "metered", METERED_APP: "hello", METERED_API_KEY: "secret" }, {
    fetch: async () => ({ ok: true, json: async () => ({ iceServers: [TURN] }) })
  });
  assert.deepEqual(malformed.iceServers, [STUN]);
});

test("Cloudflare provider keeps the existing credential API behind the abstraction", async () => {
  __iceTest.clearCache();
  const result = await getIceServers({ ICE_PROVIDER: "cloudflare", TURN_KEY_ID: "id", TURN_KEY_API_TOKEN: "token" }, {
    fetch: async (url, init) => {
      assert.match(url, /rtc\.live\.cloudflare\.com/);
      assert.equal(init.method, "POST");
      return { ok: true, json: async () => ({ iceServers: [TURN] }) };
    }
  });
  assert.deepEqual(result.iceServers, [STUN, TURN]);
  assert.equal(JSON.stringify(result).includes("token"), false);
});
