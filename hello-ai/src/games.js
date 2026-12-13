import { OPEN_INDEX_ID } from "./game-room.js";

const ROOM_ID_RE = /^\/api\/games\/([A-Za-z0-9_-]{8,64})\/(join|push|sync|signal|event|confirm|cancel)$/;
const ROOM_WS_RE = /^\/api\/games\/([A-Za-z0-9_-]{8,64})\/ws$/;

/**
 * Worker HTTP router for `/api/games*` routes backed by the `GAMES` Durable Object.
 */
export async function handleGamesRoutes(request, env, { path, cors, jsonResponse, limited, readJson, now, session }) {
  if (!env.GAMES) {
    return jsonResponse(cors, { error: "unavailable" }, 503);
  }

  const wsMatch = ROOM_WS_RE.exec(path);
  if (wsMatch && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    if (await limited(request, env, "games-sync", 60, now, session && session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
    const stub = env.GAMES.get(env.GAMES.idFromName(wsMatch[1]));
    return stub.fetch(new Request("https://games/ws", request));
  }
  if (path === "/api/games/open/ws" && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    if (await limited(request, env, "games-open", 30, now, session && session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
    const index = env.GAMES.get(env.GAMES.idFromName(OPEN_INDEX_ID));
    return index.fetch(new Request("https://games/open-ws", request));
  }
  if (path === "/api/games/open" && request.method === "GET") {
    if (await limited(request, env, "games-open", 30, now, session && session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
    const index = env.GAMES.get(env.GAMES.idFromName(OPEN_INDEX_ID));
    const res = await index.fetch(new Request("https://games/open-list"));
    return jsonResponse(cors, await res.json(), 200);
  }
  if (request.method !== "POST") return null;

  const callRoom = async (id, op, payload) => {
    const stub = env.GAMES.get(env.GAMES.idFromName(id));
    const res = await stub.fetch(
      new Request(`https://games/${op}`, {
        method: "POST",
        body: JSON.stringify({ ...payload, _now: now })
      })
    );
    return { status: res.status, body: await res.json() };
  };

  if (path === "/api/games") {
    if (await limited(request, env, "games", 60, now, session && session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
    const body = await readJson(request);
    if (typeof body.id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(body.id)) {
      return jsonResponse(cors, { error: "bad-request" }, 400);
    }
    const res = await callRoom(body.id, "create", body);
    return jsonResponse(cors, res.body, res.status);
  }

  if (path === "/api/games/summary") {
    if (await limited(request, env, "games-summary", 10, now, session && session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
    const body = await readJson(request);
    const list = body && body.games;
    if (!Array.isArray(list) || list.length > 10) {
      return jsonResponse(cors, { error: "bad-request" }, 400);
    }
    const results = await Promise.all(
      list.map(async (item) => {
        if (!item || typeof item.id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(item.id)) {
          return { id: item && item.id ? String(item.id) : "", found: false };
        }
        try {
          const res = await callRoom(item.id, "summary", { seat: item.seat, secret: item.secret });
          if (res.status !== 200) return { id: item.id, found: false };
          return res.body;
        } catch {
          return { id: item.id, found: false };
        }
      })
    );
    return jsonResponse(cors, results, 200);
  }

  const match = ROOM_ID_RE.exec(path);
  if (!match) return null;

  const [, id, op] = match;
  if (op === "sync") {
    if (await limited(request, env, "games-sync", 60, now, session && session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
  } else {
    if (await limited(request, env, "games", 60, now, session && session.id)) return jsonResponse(cors, { error: "slow-down" }, 429);
  }
  const body = await readJson(request);
  const res = await callRoom(id, op, body);
  return jsonResponse(cors, res.body, res.status);
}
