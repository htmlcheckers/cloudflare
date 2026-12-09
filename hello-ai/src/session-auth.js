import { fromB64u, toB64u } from "../public/assets/js/net/crypto-suite.js";

const encoder = new TextEncoder();
const TOKEN_TTL_MS = 60 * 60 * 1000;
const HMAC = { name: "HMAC", hash: "SHA-256" };

async function hmacKey(secret, usages) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), HMAC, false, usages);
}

export async function issueToken(env, id, shard, now) {
  const exp = now + TOKEN_TTL_MS;
  const body = `${id}.${shard}.${exp}`;
  const key = await hmacKey(env.SESSION_SECRET, ["sign"]);
  const sig = toB64u(new Uint8Array(await crypto.subtle.sign(HMAC, key, encoder.encode(body))));
  return { token: `${body}.${sig}`, exp };
}

export async function readToken(env, request, now = Date.now()) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!env.SESSION_SECRET || token.length > 512) return null;
  const parts = token.split(".");
  if (parts.length < 4) return null;

  const id = parts[0];
  const sig = parts[parts.length - 1];
  const expText = parts[parts.length - 2];
  const shard = parts.slice(1, -2).join(".");
  const exp = Number(expText);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id) || !shard || shard.length > 128 || !/^\d+$/.test(expText) || exp <= now) return null;

  try {
    const key = await hmacKey(env.SESSION_SECRET, ["verify"]);
    const body = parts.slice(0, -1).join(".");
    if (!await crypto.subtle.verify(HMAC, key, fromB64u(sig), encoder.encode(body))) return null;
    return { id, shard };
  } catch {
    return null;
  }
}
