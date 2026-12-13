# Recommendation: consolidate lobby bootstrap transports

## Summary

The lobby WebSocket now replaces the `join` / `answer` / `greet` REST exchange while it is healthy and enabled. REST remains the explicit fallback for clients without a usable WebSocket, and for socket connections that fail to establish service.

The REST routes remain in place because fallback is still required. Removing them should wait until the socket path has enough operating history to show equivalent recovery behavior.

## Implementation status

The socket-primary flow and REST fallback are implemented in `public/assets/js/net/node.js`, `greeter.js`, and `lobby-socket.js`. A lone socket peer can establish the initial seed anchor. A socket join that does not make progress falls back to REST after the configured deadline; unsupported, failed, or closed sockets also activate REST. During REST fallback, a mesh-connected peer can volunteer as a socket anchor, and REST greeter duty stops after the socket remains accepted through the failback interval. The legacy REST routes are retained.

## What the code does today

- With `wsEnabled`, `OnlineNode.start()` opens the lobby socket first and pauses REST offer polling. The first socket peer becomes a seed anchor; later peers join through anchor signaling. If socket setup fails or no link is established within `socketFallbackMs`, the node activates the REST `join` / `answer` path and REST greeter duty. See `public/assets/js/net/node.js`.
- `Greeter` continues publishing mesh candidate records while REST offer polling is paused. During fallback it creates and refreshes the REST offer pool, usually every five seconds and as often as every second when the server reports activity. See `public/assets/js/net/greeter.js`.
- The lobby socket has a different flow. A joiner sends `join`; the Durable Object asks connected anchors to negotiate direct links. Offers and answers travel as encrypted `sig` messages over the socket. Anchors are leased and report capacity. See `public/assets/js/net/lobby-socket.js` and `src/online.js` (`Bootstrap.webSocketMessage`).
- The REST bootstrap store and socket anchors remain separate state. A socket anchor does not publish its standing offers into `BootstrapStore`, and REST `join` cannot discover socket-only anchors. The client now switches between these protocols explicitly; they do not transparently share offers or join requests.
- In socket-primary mode, REST re-anchoring is disabled. During REST fallback, normal bootstrap retries and periodic re-anchoring resume. A fallback node can return to socket-primary mode after a mesh-qualified node's socket anchor is accepted for the failback interval.

## Why polling remains

The REST exchange predates the socket path and remains a compatibility fallback. It supplies its own greeter offer pool and server-side claim/answer bookkeeping. The WebSocket's `join` message asks live socket anchors to negotiate a link directly; it does not use that REST store.

Keeping both protocols provides resilience, but only one owns bootstrap activity at a time, except for the bounded failback transition.

## Remaining recommendations

1. **Treat the socket as primary when enabled, with automatic REST fallback.** Use socket `join` and direct `sig` negotiation for initial mesh entry and recovery. Use REST bootstrap immediately when `APP_WS=false` or the browser has no usable `WebSocket` implementation. If socket construction, authentication, connection timeout, or a later socket close prevents bootstrap, fall back to REST without waiting for the normal mesh retry interval.
2. **Also fall back when a connected socket makes no progress.** A socket can connect successfully but have no eligible anchors, so connection success alone is not health. If a socket `join` produces no usable link within a bounded deadline, activate REST bootstrap. Keep the socket available for reconnection, but don't let reconnect attempts suspend or repeatedly restart an already-working REST fallback.
3. **Make one transport own bootstrap and greeter duty per node.** While socket bootstrap is healthy, avoid creating and refreshing REST offer pools with `greet`. On fallback, activate the REST `join`/`answer` retry path and REST `Greeter` duty together so a seed can still serve peers. After the socket re-establishes a link and demonstrates health, stop REST retries and release REST greeter offers before returning to socket-primary mode. Allow a short, bounded transition for negotiations already in flight.
4. **Define failover as an explicit state machine.** Track socket support, connection/authentication state, join progress, last successful link, fallback activation, retry backoff, and failback cooldown. A zero-link socket join must not strand an isolated node; a socket reconnect must not create transport flapping. Preserve a clear route to REST whenever socket bootstrap is unavailable or unhealthy.
5. **Retire legacy routes only after parity is demonstrated.** The socket path must cover initial entry, seed formation, offer limits, capacity changes, duplicate join suppression, anchor expiry/succession, and clients without WebSocket support. Then remove REST `join` / `answer` / `greet` and their `BootstrapStore` offer state together, or retain them as a documented compatibility fallback.

## Follow-up sequence

### Phase 1: document and measure

Expose which transport established each link and why REST fallback activated. Record socket joins that receive zero eligible anchors, REST bootstrap successes, and greeter offer/answer activity. Avoid logging SDP or credentials.

### Phase 2: prefer the socket — implemented

For `wsEnabled` nodes, attempt socket join first. If WebSocket is unsupported or setup fails, select REST immediately. Otherwise suppress REST greet and REST join/answer while the socket path is healthy. If no mesh link is established by the recovery deadline, activate REST bootstrap and greeter duty. A mesh-qualified node may volunteer as a socket anchor during fallback; REST activity stops after that anchor remains accepted through the failback interval. In-flight REST greet calls are invalidated and the greeter slot is released on transition.

### Phase 3: simplify after operating experience

If the fallback is rarely needed and socket bootstrap covers disabled/unavailable cases through feature detection and graceful fallback, decide whether to retain REST as a fallback or remove its offer-broker routes. Update the README sequence and tests to describe the chosen contract.

## Acceptance criteria for removing REST bootstrap routes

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
