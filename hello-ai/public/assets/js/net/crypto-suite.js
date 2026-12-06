import { canon } from "./canon.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toB64u(bytes) {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64u(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export const CERT_LIFETIME_MS = 24 * 3600 * 1000;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const ECDH = { name: "ECDH", namedCurve: "P-256" };
const SIGN = { name: "ECDSA", hash: "SHA-256" };

export async function sha256Bytes(text, crypto = globalThis.crypto) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

export async function mac(secret, gameId, rev, from, to, crypto = globalThis.crypto) {
  if (typeof secret !== "string" || secret.length < 16 || secret.length > 256) throw new TypeError("Invalid seat secret");
  if (typeof gameId !== "string" || !gameId) throw new TypeError("gameId is required");
  if (!Number.isInteger(rev) || rev < 1) throw new TypeError("rev must be a positive integer");
  if (!Number.isInteger(from) || !Number.isInteger(to)) throw new TypeError("from and to must be integers");
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${gameId}|${rev}|${from}|${to}`));
  return toB64u(new Uint8Array(signature));
}

export async function peerIdOf(sp, ap, crypto = globalThis.crypto) {
  return toB64u((await sha256Bytes(`${sp}|${ap}`, crypto)).slice(0, 12));
}

/** Server side: key generation and certificate signing (used by the Worker and scripts). */
export async function generateServerKeys(crypto = globalThis.crypto) {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
  return {
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
    publicJwk: await crypto.subtle.exportKey("jwk", pair.publicKey)
  };
}

export async function createCertSigner(privateJwk, crypto = globalThis.crypto) {
  const key = await crypto.subtle.importKey("jwk", privateJwk, ECDSA, false, ["sign"]);
  return {
    async sign(payload) {
      const body = toB64u(encoder.encode(canon(payload)));
      const sig = await crypto.subtle.sign(SIGN, key, encoder.encode(body));
      return `${body}.${toB64u(new Uint8Array(sig))}`;
    }
  };
}

/**
 * Crypto used by the mesh: identities, signatures, certificate checks and
 * end-to-end encryption of routed signaling. The mesh only talks to this
 * interface, so tests can swap in a fast fake.
 */
export function createSuite({ crypto = globalThis.crypto, serverPublicJwk = null, now = Date.now } = {}) {
  const subtle = crypto.subtle;
  const verifyKeys = new Map();
  const certCache = new Map();
  let serverKey = null;

  async function publicVerifyKey(sp) {
    if (!verifyKeys.has(sp)) {
      verifyKeys.set(sp, await subtle.importKey("raw", fromB64u(sp), ECDSA, false, ["verify"]));
      if (verifyKeys.size > 2000) verifyKeys.delete(verifyKeys.keys().next().value);
    }
    return verifyKeys.get(sp);
  }

  return {
    now,

    async generateIdentity() {
      const sign = await subtle.generateKey(ECDSA, false, ["sign", "verify"]);
      const agree = await subtle.generateKey(ECDH, false, ["deriveBits"]);
      return {
        sp: toB64u(new Uint8Array(await subtle.exportKey("raw", sign.publicKey))),
        ap: toB64u(new Uint8Array(await subtle.exportKey("raw", agree.publicKey))),
        signKey: sign.privateKey,
        agreeKey: agree.privateKey,
        shared: new Map()
      };
    },

    async sign(identity, text) {
      return toB64u(new Uint8Array(await subtle.sign(SIGN, identity.signKey, encoder.encode(text))));
    },

    async verify(sp, text, sig) {
      try {
        return await subtle.verify(SIGN, await publicVerifyKey(sp), fromB64u(sig), encoder.encode(text));
      } catch {
        return false;
      }
    },

    /** Returns the certificate payload when valid, otherwise null. */
    async verifyCert(cert) {
      if (typeof cert !== "string" || cert.length > 1200) return null;
      let payload = certCache.get(cert);
      if (!payload) {
        const [body, sig] = cert.split(".");
        if (!body || !sig || !serverPublicJwk) return null;
        try {
          serverKey ||= await subtle.importKey("jwk", serverPublicJwk, ECDSA, false, ["verify"]);
          const ok = await subtle.verify(SIGN, serverKey, fromB64u(sig), encoder.encode(body));
          if (!ok) return null;
          payload = JSON.parse(decoder.decode(fromB64u(body)));
          if (payload.id !== (await peerIdOf(payload.sp, payload.ap, crypto))) return null;
        } catch {
          return null;
        }
        certCache.set(cert, payload);
        if (certCache.size > 2000) certCache.delete(certCache.keys().next().value);
      }
      return payload.exp > now() && payload.iat <= now() + 60000 ? payload : null;
    },

    /** AES-GCM key shared with the holder of `peerAp` (ECDH + HKDF). */
    async sharedKey(identity, peerAp) {
      if (identity.shared.has(peerAp)) return identity.shared.get(peerAp);
      const peer = await subtle.importKey("raw", fromB64u(peerAp), ECDH, false, []);
      const bits = await subtle.deriveBits({ name: "ECDH", public: peer }, identity.agreeKey, 256);
      const hkdf = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
      const key = await subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode("checkers-sig-v1") },
        hkdf,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
      );
      identity.shared.set(peerAp, key);
      return key;
    },

    async encrypt(key, plain, aad = "") {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
        key,
        encoder.encode(plain)
      );
      const out = new Uint8Array(12 + data.byteLength);
      out.set(iv);
      out.set(new Uint8Array(data), 12);
      return toB64u(out);
    },

    async decrypt(key, text, aad = "") {
      const bytes = fromB64u(text);
      const data = await subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(aad) },
        key,
        bytes.slice(12)
      );
      return decoder.decode(data);
    },

    mac: (secret, gameId, rev, from, to) => mac(secret, gameId, rev, from, to, crypto),
    peerIdOf: (sp, ap) => peerIdOf(sp, ap, crypto),

    randomId(bytes = 8) {
      return toB64u(crypto.getRandomValues(new Uint8Array(bytes)));
    }
  };
}
