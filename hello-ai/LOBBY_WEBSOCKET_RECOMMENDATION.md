# Recommendation: consolidate lobby bootstrap transports

## Summary

The lobby WebSocket does not currently replace the `join` / `answer` / `greet` REST exchange. It provides a second signaling path alongside that exchange. The REST path is therefore still doing real work, but the overlap is confusing and creates two bootstrap protocols to maintain.

Recommend making the WebSocket the primary bootstrap and signaling transport when `APP_WS` is enabled, while keeping the REST bootstrap as an explicit fallback for WebSocket-disabled or unavailable clients. Move in stages; do not remove the REST routes until the socket path has equivalent retry, capacity, and recovery behavior.

## What the code does today

- `OnlineNode.start()` always calls `#bootstrap()` before opening the lobby socket. `#bootstrap()` calls REST `join`, answers returned offers via REST `answer`, then retries while the mesh has fewer than two links. See `public/assets/js/net/node.js`.
- `Greeter.tick()` runs regardless of socket availability. It creates a standing pool of WebRTC offers and calls REST `greet` every tick, usually every five seconds and as often as every second when the server reports activity. See `public/assets/js/net/greeter.js`.
- The lobby socket has a different flow. A joiner sends `join`; the Durable Object asks connected anchors to negotiate direct links. Offers and answers travel as encrypted `sig` messages over the socket. Anchors are leased and report capacity. See `public/assets/js/net/lobby-socket.js` and `src/online.js` (`Bootstrap.webSocketMessage`).
- The REST bootstrap store and socket anchors are separate state. A socket anchor does not publish its standing offers into `BootstrapStore`, and REST `join` cannot discover socket-only anchors. Conversely, REST greeter offers are not automatically socket join requests. This means the two mechanisms currently complement each other as recovery/entry paths, rather than one transparently backing up the other.
- With WebSockets enabled, periodic REST re-anchoring via `anchorMs` is disabled, but initial and isolation-triggered REST bootstrap retries remain. The greeter's REST `greet` loop also remains enabled.

## Why polling remains

The REST exchange predates the socket path and remains the general bootstrap mechanism used by the client. It also supplies the greeter offer pool and server-side claim/answer bookkeeping. The WebSocket's `join` message is not a request to that store: it asks live socket anchors to negotiate a link directly. As currently wired, a socket can improve signaling latency and provide anchor-based mesh repair without replacing the REST greeter loop.

Keeping both paths can provide resilience, but the fallback is implicit. It increases implementation surface, and it can cause redundant bootstrap attempts or leave maintainers unsure which path should be responsible for entry and recovery.

## Recommended direction

1. **Treat the socket as primary when enabled, with automatic REST fallback.** Use socket `join` and direct `sig` negotiation for initial mesh entry and recovery. Use REST bootstrap immediately when `APP_WS=false` or the browser has no usable `WebSocket` implementation. If socket construction, authentication, connection timeout, or a later socket close prevents bootstrap, fall back to REST without waiting for the normal mesh retry interval.
2. **Also fall back when a connected socket makes no progress.** A socket can connect successfully but have no eligible anchors, so connection success alone is not health. If a socket `join` produces no usable link within a bounded deadline, activate REST bootstrap. Keep the socket available for reconnection, but don't let reconnect attempts suspend or repeatedly restart an already-working REST fallback.
3. **Make one transport own bootstrap and greeter duty per node.** While socket bootstrap is healthy, avoid creating and refreshing REST offer pools with `greet`. On fallback, activate the REST `join`/`answer` retry path and REST `Greeter` duty together so a seed can still serve peers. After the socket re-establishes a link and demonstrates health, stop REST retries and release REST greeter offers before returning to socket-primary mode. Allow a short, bounded transition for negotiations already in flight.
4. **Define failover as an explicit state machine.** Track socket support, connection/authentication state, join progress, last successful link, fallback activation, retry backoff, and failback cooldown. A zero-link socket join must not strand an isolated node; a socket reconnect must not create transport flapping. Preserve a clear route to REST whenever socket bootstrap is unavailable or unhealthy.
5. **Retire legacy routes only after parity is demonstrated.** The socket path must cover initial entry, seed formation, offer limits, capacity changes, duplicate join suppression, anchor expiry/succession, and clients without WebSocket support. Then remove REST `join` / `answer` / `greet` and their `BootstrapStore` offer state together, or retain them as a documented compatibility fallback.

## Suggested sequence

### Phase 1: document and measure

Expose which transport established each link and why REST fallback activated. Record socket joins that receive zero eligible anchors, REST bootstrap successes, and greeter offer/answer activity. Avoid logging SDP or credentials.

### Phase 2: prefer the socket

For `wsEnabled` nodes, attempt socket join first. If WebSocket is unsupported or setup fails, select REST immediately. Otherwise suppress REST greet and REST join/answer while the socket path is healthy. If no mesh link is established by the recovery deadline, activate REST bootstrap and greeter duty while socket reconnects continue in the background. After the socket has established a link and remained stable for a failback interval, stop REST activity and return to socket-primary mode. Cancel or drain outstanding REST offer negotiations during either transition.

### Phase 3: simplify after operating experience

If the fallback is rarely needed and socket bootstrap covers disabled/unavailable cases through feature detection and graceful fallback, decide whether to retain REST as a fallback or remove its offer-broker routes. Update the README sequence and tests to describe the chosen contract.

## Acceptance criteria for a future migration

- A first peer can form a seed and a second peer can join it with WebSockets enabled.
- A client with WebSockets disabled or blocked still joins and can greet over REST.
- A connected socket with no eligible anchors activates REST fallback instead of waiting indefinitely.
- WebSocket unsupported, connection/authentication failure, timeout, and unexpected close all select REST fallback without requiring a page reload.
- REST bootstrap continues to provide service during socket reconnects; recovery does not start duplicate greeter offer pools or flap transports.
- Anchor loss, capacity exhaustion, reconnect, tab visibility changes, and shard partition recovery do not strand a node.
- Only one bootstrap transport is actively creating offers for a node at a time, except during a bounded transition.
- Tests cover both the socket-primary path and each fallback trigger before the REST implementation is removed.

## Relevant implementation points

- `public/assets/js/net/node.js`: initial/retry REST bootstrap, socket lifecycle, and transport selection.
- `public/assets/js/net/greeter.js`: periodic REST offer creation, `greet` calls, and answer consumption.
- `public/assets/js/net/lobby-socket.js`: socket join, status, volunteering, encrypted signaling, and relay.
- `src/online.js`: REST dispatch, socket authentication, anchor leases, join routing, and signal delivery.
- `src/bootstrap-store.js`: REST greeter offer pool, claims, answers, and expiry.
- `README.md`: currently describes REST bootstrap as the main entry flow and the WebSocket only as lobby signaling; update it when behavior changes.
