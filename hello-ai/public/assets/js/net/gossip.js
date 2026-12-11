import { canon } from "./canon.js";
import { isRuleset } from "../core/rulesets.js";
import { sanitizeName } from "./protocol.js";

export const BUCKETS = 16;

export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Verified certificates of peers we know about (also the passive view of the mesh). */
export class Directory {
  constructor({ suite, shard = null, now = Date.now, max = 400 }) {
    this.suite = suite;
    this.shard = shard;
    this.now = now;
    this.max = max;
    this.map = new Map(); // id -> { cert, info, via, seenAt }
  }

  /** Verify and store a certificate. Returns its payload or null. */
  async add(cert, via = null) {
    const info = await this.suite.verifyCert(cert);
    if (!info || (this.shard && info.shard !== this.shard)) return null;
    const entry = this.map.get(info.id);
    if (entry) {
      entry.seenAt = this.now();
      if (via && !entry.via) entry.via = via; // a weak hint never replaces a path learned from real traffic
    } else {
      this.map.set(info.id, { cert, info, via, seenAt: this.now() });
      if (this.map.size > this.max) this.#evict();
    }
    return info;
  }

  #evict() {
    let oldest = null;
    for (const [id, entry] of this.map) if (!oldest || entry.seenAt < oldest.seenAt) oldest = { id, ...entry };
    if (oldest) this.map.delete(oldest.id);
  }

  get(id) {
    return this.map.get(id) || null;
  }

  info(id) {
    const entry = this.map.get(id);
    return entry && entry.info.exp > this.now() ? entry.info : null;
  }

  /** Record the neighbour through which traffic from/for `id` arrived (reverse path). */
  setVia(id, via) {
    const entry = this.map.get(id);
    if (entry) entry.via = via;
  }

  get size() {
    return this.map.size;
  }

  ids() {
    return [...this.map.keys()];
  }

  remove(id) {
    this.map.delete(id);
  }

  /** Up to n random certificates (for shuffles), skipping `exclude` ids. */
  sample(n, exclude = [], rng = Math.random) {
    const pool = [...this.map.entries()].filter(([id, e]) => !exclude.includes(id) && e.info.exp > this.now());
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, n).map(([, e]) => e.cert);
  }
}

export async function makePresence({ suite, identity, seq, listings, alive = listings.length > 0, now, ttlMs, tombstoneMs = 120000 }) {
  const rec = {
    t: "pres",
    owner: identity.id,
    seq,
    exp: Math.round(now + (alive ? ttlMs : tombstoneMs)),
    listings
  };
  rec.sig = await suite.sign(identity, canon(rec));
  return rec;
}

const LISTING_ID = /^[A-Za-z0-9]{1,8}$/;
const ROOM_ID = /^[A-Za-z0-9_-]{8,64}$/;
const CLAIM = /^[A-Za-z0-9_-]{16,64}$/;

/** A listing has either no room, or a room id with its claim secret (both or neither). */
function roomFieldsOk(l) {
  if (l.room === undefined) return l.claim === undefined;
  return ROOM_ID.test(l.room) && CLAIM.test(l.claim);
}

function validShape(rec, now) {
  if (!rec || rec.t !== "pres" || typeof rec.owner !== "string" || rec.owner.length > 32) return false;
  if (!Number.isInteger(rec.seq) || rec.seq < 1 || typeof rec.sig !== "string" || rec.sig.length > 120) return false;
  if (!Number.isInteger(rec.exp) || rec.exp <= now || rec.exp > now + 300000) return false;
  if (!Array.isArray(rec.listings) || rec.listings.length > 5) return false;
  return rec.listings.every(
    (l) =>
      l &&
      LISTING_ID.test(l.id) &&
      typeof l.name === "string" &&
      sanitizeName(l.name, "") === l.name &&
      isRuleset(l.ruleset) &&
      (l.color === "white" || l.color === "black") &&
      roomFieldsOk(l)
  );
}

/**
 * The lobby: one signed "presence" record per owner listing that owner's open
 * games. Higher seq wins; an empty listings array is a tombstone.
 */
export class PresenceTable {
  constructor({ suite, directory, now = Date.now, minIntervalMs = 2000, maxOwners = 600 }) {
    this.suite = suite;
    this.directory = directory;
    this.now = now;
    this.minIntervalMs = minIntervalMs;
    this.maxOwners = maxOwners;
    this.entries = new Map(); // owner -> { rec, acceptedAt }
  }

  get(owner) {
    return this.entries.get(owner) || null;
  }

  /** @returns "new" | "stale" | "invalid" | "throttled" | "unknown" (owner cert not known) */
  async accept(rec, { trusted = false } = {}) {
    const now = this.now();
    if (!validShape(rec, now)) return "invalid";
    const known = this.entries.get(rec.owner);
    if (known && known.rec.seq >= rec.seq) return "stale";
    if (!trusted) {
      if (known && rec.listings.length > 0 && now - known.acceptedAt < this.minIntervalMs) return "throttled";
      if (!known && this.entries.size >= this.maxOwners) return "throttled";
      const info = this.directory.info(rec.owner);
      if (!info) return "unknown";
      if (!(await this.suite.verify(info.sp, canon(rec), rec.sig))) return "invalid";
      const again = this.entries.get(rec.owner); // may have changed while verifying
      if (again && again.rec.seq >= rec.seq) return "stale";
    }
    this.entries.set(rec.owner, { rec, acceptedAt: now });
    return "new";
  }

  /** Drop expired records; returns true if the visible lobby changed. */
  expire() {
    const now = this.now();
    let changed = false;
    for (const [owner, { rec }] of this.entries) {
      if (rec.exp <= now) {
        if (rec.listings.length) changed = true;
        this.entries.delete(owner);
      }
    }
    return changed;
  }

  listings() {
    const now = this.now();
    const out = [];
    for (const [owner, { rec }] of this.entries) {
      if (rec.exp <= now) continue;
      for (const l of rec.listings) {
        const room = l.room === undefined ? {} : { room: l.room, claim: l.claim };
        out.push({ key: `${owner}:${l.id}`, owner, id: l.id, name: l.name, ruleset: l.ruleset, color: l.color, exp: rec.exp, ...room });
      }
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  static bucketOf(owner) {
    return fnv1a(owner) % BUCKETS;
  }

  /** Compact summary for anti-entropy: record count plus one hash per bucket. */
  digest() {
    const b = Array(BUCKETS).fill(0);
    for (const [owner, { rec }] of this.entries) {
      const i = PresenceTable.bucketOf(owner);
      b[i] = (b[i] + fnv1a(`${owner}:${rec.seq}`)) >>> 0;
    }
    return { n: this.entries.size, b };
  }

  recordsIn(buckets, limit = 40) {
    const wanted = new Set(buckets);
    const out = [];
    for (const [owner, { rec }] of this.entries) {
      if (wanted.has(PresenceTable.bucketOf(owner))) out.push(rec);
      if (out.length >= limit) break;
    }
    return out;
  }
}

const CLASSES = new Set(["desktop", "mobile", "unknown"]);

/**
 * Candidate record for anchor election (layer 1, see election.js). Same rules as presence:
 * signed, higher seq wins, expires after its TTL. capacity 0 means "not serving", which
 * is how a peer withdraws (a tombstone), so it is accepted and ranked as ineligible.
 */
export async function makeCandidate({ suite, identity, seq, now, ttlMs, cls, uptimeMs, capacity, anchor }) {
  const rec = { t: "cand", owner: identity.id, seq, exp: Math.round(now + ttlMs), cls, uptimeMs: Math.round(uptimeMs), capacity, anchor: Boolean(anchor) };
  rec.sig = await suite.sign(identity, canon(rec));
  return rec;
}

/** Short-lived signed request from an anchor asking mesh candidates to fill free slots. */
export async function makeAnchorCall({ suite, identity, shard, epoch, need, now, ttlMs = 30000 }) {
  const rec = {
    t: "anchor-call", owner: identity.id, cert: identity.cert, shard,
    epoch, need, exp: Math.round(now + ttlMs)
  };
  rec.sig = await suite.sign(identity, canon(rec));
  return rec;
}

function candidateShapeOk(rec, now) {
  if (!rec || rec.t !== "cand" || typeof rec.owner !== "string" || rec.owner.length > 32) return false;
  if (!Number.isInteger(rec.seq) || rec.seq < 1 || typeof rec.sig !== "string" || rec.sig.length > 120) return false;
  if (!Number.isInteger(rec.exp) || rec.exp <= now || rec.exp > now + 300000) return false;
  if (!CLASSES.has(rec.cls)) return false;
  if (!Number.isInteger(rec.uptimeMs) || rec.uptimeMs < 0 || rec.uptimeMs > 1e12) return false;
  if (!Number.isInteger(rec.capacity) || rec.capacity < 0 || rec.capacity > 4) return false;
  return typeof rec.anchor === "boolean";
}

/** Candidate records for anchor election. Keyed by owner; expired records are dropped by expire(). */
export class CandidateTable {
  constructor({ directory, now = Date.now, suite = null, maxOwners = 600 }) {
    this.directory = directory;
    this.now = now;
    this.suite = suite;
    this.maxOwners = maxOwners;
    this.entries = new Map(); // owner -> rec
  }

  get(owner) {
    const rec = this.entries.get(owner);
    return rec && rec.exp > this.now() ? rec : null;
  }

  /** @returns "new" | "stale" | "invalid" | "throttled" | "unknown" */
  async accept(rec, { trusted = false } = {}) {
    const now = this.now();
    if (!candidateShapeOk(rec, now)) return "invalid";
    const known = this.entries.get(rec.owner);
    if (known && known.seq >= rec.seq) return "stale";
    if (!trusted) {
      if (!known && this.entries.size >= this.maxOwners) return "throttled";
      const info = this.directory ? this.directory.info(rec.owner) : null;
      if (!info) return "unknown";
      if (!(await this.suite.verify(info.sp, canon(rec), rec.sig))) return "invalid";
      const again = this.entries.get(rec.owner);
      if (again && again.seq >= rec.seq) return "stale";
    }
    this.entries.set(rec.owner, rec);
    return "new";
  }

  expire() {
    const now = this.now();
    for (const [owner, rec] of this.entries) if (rec.exp <= now) this.entries.delete(owner);
  }

  /** Live records in owner order, with `id` set for election.js. */
  candidates() {
    const now = this.now();
    return [...this.entries.values()]
      .filter((rec) => rec.exp > now)
      .sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0))
      .map((rec) => ({ id: rec.owner, cls: rec.cls, uptimeMs: rec.uptimeMs, capacity: rec.capacity, anchor: rec.anchor }));
  }

  /** Live records whose owner falls in the given digest buckets (same bucketing as PresenceTable). */
  recordsIn(buckets, limit = 40) {
    const wanted = new Set(buckets);
    const now = this.now();
    const out = [];
    for (const [owner, rec] of this.entries) {
      if (rec.exp > now && wanted.has(fnv1a(owner) % BUCKETS)) out.push(rec);
      if (out.length >= limit) break;
    }
    return out;
  }

  digest() {
    const b = Array(BUCKETS).fill(0);
    for (const [owner, rec] of this.entries) {
      const i = fnv1a(owner) % BUCKETS;
      b[i] = (b[i] + fnv1a(`${owner}:${rec.seq}`)) >>> 0;
    }
    return { n: this.entries.size, b };
  }
}
