export const SCHEMA_VERSION = 1;
export const RECORD_PREFIX = "checkers_game_v1_";
export const INDEX_KEY = "checkers_game_index_v1";
export const LAST_GAME_KEY = "checkers_last_game_v1";
export const INDEX_LIMIT = 20;
export const ACTIVE_TTL_MS = 30 * 24 * 3600 * 1000;
export const FINISHED_TTL_MS = 7 * 24 * 3600 * 1000;

const recordKey = (id) => `${RECORD_PREFIX}${id}`;

function parseJson(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeRemove(storage, key) {
  if (!storage) return;
  if (typeof storage.remove === "function") storage.remove(key);
  else storage.set(key, "");
}

function normalizeRecord(input, timestamp) {
  if (!input || typeof input.id !== "string" || !input.id) {
    throw new TypeError("Game record must include a non-empty string id");
  }
  const log = Array.isArray(input.log)
    ? input.log.map((step) => (Array.isArray(step) ? [step[0], step[1]] : [step.from, step.to]))
    : [];
  const macs = Array.isArray(input.macs)
    ? log.map((_, i) => (typeof input.macs[i] === "string" ? input.macs[i] : ""))
    : log.map(() => "");
  const status = input.status === "over" ? "over" : "playing";
  const createdAt = Number.isFinite(input.createdAt) ? input.createdAt : timestamp;
  const updatedAt = Number.isFinite(input.updatedAt) ? input.updatedAt : timestamp;
  return {
    v: SCHEMA_VERSION,
    id: input.id,
    mode: input.mode === "async" ? "async" : "live",
    opponentKind: input.opponentKind === "computer" ? "computer" : "remote",
    difficulty: typeof input.difficulty === "string" ? input.difficulty : "easy",
    persona: typeof input.persona === "string" ? input.persona : "",
    ruleset: input.ruleset || "british",
    myColor: input.myColor === "black" ? "black" : "white",
    myName: typeof input.myName === "string" ? input.myName : "Player",
    opponentName: typeof input.opponentName === "string" ? input.opponentName : "Opponent",
    seatOpen: input.seatOpen === true,
    seatSecret: typeof input.seatSecret === "string" ? input.seatSecret : "",
    log,
    macs,
    rev: Number.isInteger(input.rev) ? input.rev : log.length,
    notation: typeof input.notation === "string" ? input.notation : "",
    outbox: Array.isArray(input.outbox) ? input.outbox.map((item) => ({ ...item })) : [],
    serverRev: Number.isInteger(input.serverRev) ? input.serverRev : 0,
    status,
    result: input.result && typeof input.result === "object"
      ? { winnerColor: input.result.winnerColor ?? null, reason: input.result.reason || "" }
      : null,
    createdAt,
    updatedAt
  };
}

function toIndexEntry(record, myTurn = false) {
  return {
    id: record.id,
    myName: record.myName,
    opponentName: record.opponentName,
    seatOpen: record.seatOpen === true,
    ruleset: record.ruleset,
    myColor: record.myColor,
    opponentKind: record.opponentKind,
    status: record.status,
    myTurn: record.status === "playing" && Boolean(myTurn),
    updatedAt: record.updatedAt
  };
}

/**
 * Local persistence for resumable games (records, index, last-game pointer,
 * TTL pruning, quota-safe writes and pagehide flush).
 */
export function createGameStore({
  storage,
  now = Date.now,
  onWarning = (warning) => console.warn("GameStore warning:", warning)
} = {}) {
  const memoryCache = new Map();
  const dirtyIds = new Set();

  function warn(code, detail = {}) {
    try {
      onWarning({ code, ...detail });
    } catch {
      /* ignore warning handler errors */
    }
  }

  function write(key, value) {
    if (!storage || typeof storage.set !== "function") return false;
    return storage.set(key, value) !== false;
  }

  function isExpired(entry, current) {
    if (!entry || typeof entry.id !== "string" || !Number.isFinite(entry.updatedAt)) return true;
    const age = current - entry.updatedAt;
    if (entry.status === "over") return age > FINISHED_TTL_MS;
    return age > ACTIVE_TTL_MS;
  }

  function readRawIndex() {
    if (!storage || typeof storage.get !== "function") return [];
    const parsed = parseJson(storage.get(INDEX_KEY, null), []);
    return Array.isArray(parsed) ? parsed : [];
  }

  function writeIndex(entries) {
    const ok = write(INDEX_KEY, JSON.stringify(entries));
    if (!ok) warn("quota-exceeded", { key: INDEX_KEY });
    return ok;
  }

  /**
   * Drops expired entries, then, when the index is over INDEX_LIMIT, evicts in this order:
   * finished games, unfinished computer games, and only last unfinished online games
   * (their record holds the seat secret needed to resume them). Within a class the
   * oldest entry goes first. `kept` is returned newest first.
   */
  function pruneEntries(entries, current) {
    const removed = [];
    const live = [];
    for (const entry of entries) {
      if (!entry || typeof entry.id !== "string") continue;
      if (isExpired(entry, current)) removed.push(entry.id);
      else live.push(entry);
    }
    // 2 = unfinished online game, 1 = unfinished computer game, 0 = finished
    const rank = (entry) => (entry.status === "over" ? 0 : entry.opponentKind === "computer" ? 1 : 2);
    const newestFirst = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
    const keepIds = new Set(
      [...live]
        .sort((a, b) => rank(b) - rank(a) || newestFirst(a, b))
        .slice(0, INDEX_LIMIT)
        .map((entry) => entry.id)
    );
    const kept = live.filter((entry) => keepIds.has(entry.id)).sort(newestFirst);
    for (const entry of live) if (!keepIds.has(entry.id)) removed.push(entry.id);
    return { kept, removed };
  }

  function syncLastGame(entries, preferredId = null) {
    const currentLast = getLastGameId();
    if (preferredId) {
      const target = entries.find((e) => e.id === preferredId);
      if (target && target.status === "playing") {
        if (!write(LAST_GAME_KEY, preferredId)) warn("quota-exceeded", { key: LAST_GAME_KEY });
        return;
      }
    }
    if (currentLast && entries.some((e) => e.id === currentLast && e.status === "playing")) return;
    const nextActive = entries.find((e) => e.status === "playing");
    if (nextActive) {
      if (!write(LAST_GAME_KEY, nextActive.id)) warn("quota-exceeded", { key: LAST_GAME_KEY });
    } else {
      safeRemove(storage, LAST_GAME_KEY);
    }
  }

  function get(id) {
    if (typeof id !== "string" || !id) return null;
    if (storage && typeof storage.get === "function") {
      const parsed = parseJson(storage.get(recordKey(id), null), null);
      if (parsed && parsed.v === SCHEMA_VERSION && parsed.id === id) {
        return normalizeRecord(parsed, now());
      }
    }
    const cached = memoryCache.get(id);
    return cached ? normalizeRecord(cached, now()) : null;
  }

  function list() {
    return prune().kept;
  }

  function prune() {
    const current = now();
    const raw = readRawIndex();
    const { kept, removed } = pruneEntries(raw, current);
    for (const id of removed) {
      safeRemove(storage, recordKey(id));
      memoryCache.delete(id);
      dirtyIds.delete(id);
    }
    if (removed.length > 0 || kept.length !== raw.length) {
      writeIndex(kept);
      syncLastGame(kept);
    }
    return { kept, removed };
  }

  function save(input, { myTurn } = {}) {
    const timestamp = now();
    const existing = get(input.id);
    const record = normalizeRecord(
      {
        ...existing,
        ...input,
        createdAt: existing ? existing.createdAt : (input.createdAt ?? timestamp),
        updatedAt: input.updatedAt ?? timestamp
      },
      timestamp
    );
    memoryCache.set(record.id, record);

    const key = recordKey(record.id);
    const evictedIds = new Set();
    let ok = write(key, JSON.stringify(record));
    if (!ok) {
      prune();
      const index = readRawIndex();
      for (let i = index.length - 1; i >= 0 && !ok; i--) {
        if (index[i].id !== record.id && index[i].status === "over") {
          evictedIds.add(index[i].id);
          safeRemove(storage, recordKey(index[i].id));
          memoryCache.delete(index[i].id);
          ok = write(key, JSON.stringify(record));
        }
      }
    }
    if (!ok) {
      const compact = { ...record, macs: record.macs.map(() => "") };
      ok = write(key, JSON.stringify(compact));
    }
    if (!ok) {
      dirtyIds.add(record.id);
      warn("quota-exceeded", { id: record.id });
    } else {
      dirtyIds.delete(record.id);
    }

    const computedTurn =
      myTurn !== undefined
        ? myTurn
        : record.notation
          ? record.notation.startsWith(record.myColor[0])
          : record.myColor === "white";
    const rawIndex = readRawIndex().filter(
      (entry) => entry && entry.id !== record.id && !evictedIds.has(entry.id)
    );
    rawIndex.unshift(toIndexEntry(record, computedTurn));
    const { kept, removed } = pruneEntries(rawIndex, timestamp);
    for (const removedId of removed) {
      safeRemove(storage, recordKey(removedId));
      memoryCache.delete(removedId);
      dirtyIds.delete(removedId);
    }
    writeIndex(kept);
    syncLastGame(kept, record.status === "playing" ? record.id : null);
    return { ok, quotaExceeded: !ok, record };
  }

  function checkpointStep(id, step) {
    const current = get(id);
    if (!current || !step || !step.snapshot) return null;
    const { snapshot, by, from, to, mac = "", rev } = step;
    const outbox = current.outbox.slice();
    if (by === "player" && !outbox.some((item) => item.rev === rev)) {
      outbox.push({ rev, from, to, mac, at: now() });
    }
    const myTurn = snapshot.status === "playing" && snapshot.turnColor === current.myColor;
    return save(
      {
        ...current,
        ruleset: snapshot.ruleset,
        myColor: snapshot.humanColor,
        log: snapshot.log,
        macs: snapshot.macs,
        rev: snapshot.rev,
        notation: snapshot.notation,
        outbox,
        status: snapshot.status === "over" ? "over" : "playing",
        updatedAt: now()
      },
      { myTurn }
    );
  }

  function markOver(id, result) {
    const current = get(id);
    if (!current) return null;
    return save(
      {
        ...current,
        status: "over",
        result: result
          ? { winnerColor: result.winnerColor ?? null, reason: result.reason || "" }
          : null,
        updatedAt: now()
      },
      { myTurn: false }
    );
  }

  function markDelivered(id, upToRev) {
    const current = get(id);
    if (!current) return null;
    const outbox = current.outbox.filter((item) => item.rev > upToRev);
    return save({ ...current, outbox, updatedAt: now() });
  }

  function setMoveMac(id, rev, mac) {
    const current = get(id);
    if (!current || !Number.isInteger(rev) || typeof mac !== "string") return null;
    const macs = current.macs.slice();
    if (rev < 1 || rev > macs.length) return null;
    macs[rev - 1] = mac;
    const outbox = current.outbox.map((step) => step.rev === rev ? { ...step, mac } : step);
    return save({ ...current, macs, outbox, updatedAt: now() });
  }

  function remove(id) {
    if (typeof id !== "string" || !id) return;
    safeRemove(storage, recordKey(id));
    memoryCache.delete(id);
    dirtyIds.delete(id);
    const kept = readRawIndex().filter((entry) => entry && entry.id !== id);
    writeIndex(kept);
    syncLastGame(kept);
  }

  function getLastGameId() {
    if (!storage || typeof storage.get !== "function") return null;
    const id = storage.get(LAST_GAME_KEY, null);
    return typeof id === "string" && id ? id : null;
  }

  function getLastGame() {
    const id = getLastGameId();
    if (!id) return null;
    const record = get(id);
    return record && record.status === "playing" ? record : null;
  }

  function flush() {
    let allOk = true;
    for (const id of [...dirtyIds]) {
      const cached = memoryCache.get(id);
      if (!cached) {
        dirtyIds.delete(id);
        continue;
      }
      const res = save(cached);
      if (!res.ok) allOk = false;
    }
    return allOk;
  }

  return {
    get,
    save,
    checkpointStep,
    markOver,
    markDelivered,
    setMoveMac,
    list,
    remove,
    prune,
    getLastGameId,
    getLastGame,
    flush,
    dirtyCount: () => dirtyIds.size
  };
}
