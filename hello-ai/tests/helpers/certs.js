import { createSuite, createCertSigner, generateServerKeys } from "../../public/assets/js/net/crypto-suite.js";

/** A real server key pair, a real suite and a helper that issues certificates like the Worker does. */
export async function makeAuthority({ now = Date.now, shard = "eu-0" } = {}) {
  const keys = await generateServerKeys();
  const signer = await createCertSigner(keys.privateJwk);
  const suite = createSuite({ serverPublicJwk: keys.publicJwk, now });
  async function issue(identity, lifetimeMs = 24 * 3600 * 1000) {
    const id = await suite.peerIdOf(identity.sp, identity.ap);
    const t = now();
    identity.id = id;
    identity.cert = await signer.sign({ v: 1, id, sp: identity.sp, ap: identity.ap, shard, iat: t, exp: t + lifetimeMs });
    return identity;
  }
  return { keys, signer, suite, issue };
}
