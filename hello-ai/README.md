# HELLO AI - a checkers game hosted via cloudflare


## Development method
Vibe coding

## run locally
node scripts/gen-keys.mjs
npx wrangler dev --var "ALLOWED_ORIGINS:" --ip 0.0.0.0


## Deploy
npx wrangler deploy

## test
npm test

## Architecture

### Protocol

Online play uses three communication paths. Moves and encrypted signaling are stored by a per-game Durable Object (`GameRoom`) for synchronization and resume; peer chat stays on the direct WebRTC connection and is never stored.

```mermaid
flowchart LR
  Browser1[Browser A] -->|HTTPS API| Worker[Cloudflare Worker]
  Browser1 <-->|WebRTC data channels| Browser2[Browser B]
  Browser1 <-->|Lobby and game gossip| Browser3[Other browsers]
  Worker -->|Durable Object| Bootstrap[Bootstrap greeters]
```

1. **Start a session.** The browser asks `GET /api/keys` for the server's public certificate key, then creates a temporary signing and encryption key pair. `POST /api/session` validates the keys and, when configured, a Turnstile token. The Worker returns a short-lived session token, a membership certificate, and the shard name.
2. **Find the mesh.** With WebSockets enabled, the browser first connects to the lobby Durable Object. An initial peer volunteers as the seed anchor; later peers ask live anchors to negotiate direct WebRTC links, with signaling sent over the socket. If WebSockets are disabled, unavailable, or fail to establish a link within the recovery window, the browser falls back to `POST /api/bootstrap/join`, `/answer`, and `/greet`. REST greeter offers are paused while socket bootstrap is healthy and resume during fallback.
3. **Build the lobby mesh.** Peers authenticate with membership certificates over direct WebRTC data channels. They exchange signed presence records that list open public games. If records arrive over an eager/lazy gossip link, anti-entropy digests and shuffles repair missing or stale information. Private invite links are also carried by the mesh; they contain the host certificate, game ID, and secret.
4. **Open a game.** The host publishes a game listing. A guest asks the host through an encrypted, routed WebRTC signal. The signal creates a separate direct game connection with two ordered data channels: `game` for protocol messages and `chat` for peer chat. The host and guest exchange and validate moves locally, while game state is checked for desynchronization.
5. **Keep and leave.** While waiting, the browser maintains its mesh presence and socket anchor lease; REST fallback periodically re-joins the bootstrap service to heal partitions. Playing runs on its own connection and does not change the lobby links. Closing or leaving the game withdraws the listing.

#### HTTP APIs

| API | Purpose | What is sent |
|---|---|---|
| `GET /api/keys` | Get the public key used to verify membership certificates | No session token |
| `POST /api/session` | Create a temporary membership session | Public signing/encryption keys and optional Turnstile token |
| `POST /api/bootstrap/join` | Get initial greeter offers | Bearer session token |
| `POST /api/bootstrap/answer` | Complete an initial greeter offer | Offer ID, claim token, and SDP answer |
| `POST /api/bootstrap/greet` | Maintain a greeter slot and return accepted joiners | Epoch, active offers, and kept offer IDs |
| `POST /api/bootstrap/leave` | Remove the peer as a greeter | Bearer session token |
| `POST /api/turn` | Optional TURN credentials | Bearer session token; the client requests it for game connections (Metered TURN when configured, public STUN otherwise) |
| `POST /chat` | Optional LLM chat proxy | Chat request/context; separate from peer-to-peer game chat |

The bootstrap APIs and `/chat` use HTTPS. Online game discovery and play use WebRTC data channels. A WebSocket to the bootstrap Durable Object carries lobby signaling, and a WebSocket to each live game's `GameRoom` carries change notices (both on unless `APP_WS=false`; REST bootstrap and game sync remain fallbacks). If REST fallback is active and a socket anchor later becomes available, the node returns to socket bootstrap after the anchor accepts it. Mesh gossip and routed signaling are certificate-authenticated and encrypted; the server's bootstrap Durable Object is deliberately ephemeral and does not store listings, moves, or chat (planned resumable/async games will store move logs in a separate `GameRoom` Durable Object with flexible sync/retention and local-storage merge reconciliation, while keeping peer chat unstored).

#### REST bootstrap fallback sequence: two peers

This fallback is used when lobby WebSockets are disabled or unavailable. It shows Browser B volunteering as a REST greeter and Browser A joining through its offer. Each browser first creates its own temporary keys and session. The IDs `peer-A`, `peer-B`, `offer-17`, and `claim-abc` below are illustrative.

```mermaid
sequenceDiagram
  autonumber
  participant A as Browser A (joiner)
  participant B as Browser B (greeter)
  participant W as Cloudflare Worker
  participant D as Bootstrap Durable Object

  A->>W: GET /api/keys
  W-->>A: {kid, pub}
  A->>W: POST /api/session {sp, ap, turnstileToken?}
  W-->>A: {token, cert, shard}
  B->>W: GET /api/keys
  W-->>B: {kid, pub}
  B->>W: POST /api/session {sp, ap, turnstileToken?}
  W-->>B: {token, cert, shard}

  Note over B,W: B sends a heartbeat every 5 seconds with offers to add or retain
  B->>W: POST /api/bootstrap/greet<br/>Bearer B token<br/>{epoch: 42, add: [{id: "offer-17", sdp: "offer SDP"}], keep: []}
  W->>D: greet with B's peerId from its token
  D-->>W: {ids: ["offer-17"], answers: [], population: 2}
  W-->>B: {ids: ["offer-17"], answers: [], population: 2}
  Note over D: The DO stores offer-17 under peer-B as an open offer with its SDP

  A->>W: POST /api/bootstrap/join<br/>Bearer A token<br/>{}
  W->>D: join with A's peerId from its token
  D-->>W: {offers: [{id: "peer-B:offer-17", greeterId: "peer-B", claimToken: "claim-abc", offer: "offer SDP"}], population: 2}
  W-->>A: same offers and population
  Note over D: The offer becomes claimed by peer-A with a claim token and claim time

  Note over A: A creates an SDP answer to the returned offer
  A->>W: POST /api/bootstrap/answer<br/>Bearer A token<br/>{id: "peer-B:offer-17", claimToken: "claim-abc", answer: "answer SDP"}
  W->>D: answer with A's peerId from its token
  D-->>W: {ok: true}
  W-->>A: {ok: true}
  Note over D: The offer is now answered and the DO stores the answer SDP

  Note over B,W: On its next greet heartbeat, B keeps offer-17 while polling for the joiner's answer
  B->>W: POST /api/bootstrap/greet<br/>Bearer B token<br/>{epoch: 42, add: [], keep: ["offer-17"]}
  W->>D: greet with B's peerId from its token
  D-->>W: {answers: [{id: "offer-17", answer: "answer SDP"}], ids: [], hot: true, population: 2}
  W-->>B: same answers and status
  Note over D: The DO removes this one-time offer after returning its answer
  Note over A,B: B applies the answer and both browsers run ICE connectivity checks
  Note over A,B: Once ICE succeeds the negotiated WebRTC mesh data channel opens

  opt If the client explicitly calls the leave endpoint
    A->>W: POST /api/bootstrap/leave<br/>Bearer A token<br/>{}
    W->>D: leave with A's peerId from its token
    D-->>W: {ok: true}
    W-->>A: {ok: true}
  end
```

The `offer-17` ID is the greeter's local offer key. `join` returns it qualified with the greeter's peer ID (`peer-B:offer-17`) so the later `/answer` can be matched to the right greeter; the `claimToken` prevents another peer from answering that claimed offer. In `greet`, `keep` uses the original local offer ID (`offer-17`), not the qualified ID. The SDP fields carry WebRTC negotiation data, including ICE candidates; these endpoints do not carry game moves or chat.

#### Example Durable Object state

The bootstrap Durable Object keeps this state in memory for its shard. The example below shows the offer after A has answered but before B's next `greet`; timestamps and SDP are illustrative.

```json
{
  "peers": {
    "peer-A": 1710000000000,
    "peer-B": 1710000000000
  },
  "greeters": {
    "peer-B": {
      "lastSeen": 1710000000000,
      "offers": {
        "offer-17": {
          "id": "offer-17",
          "sdp": "<B's offer SDP>",
          "state": "answered",
          "claimToken": "claim-abc",
          "claimedBy": "peer-A",
          "claimedAt": 1710000001000,
          "answer": "<A's answer SDP>"
        }
      }
    }
  }
}
```

`peers` is only used for an approximate population count. Each greeter entry has a heartbeat time and a map of temporary offers. An offer starts `open`, becomes `claimed` when a joiner receives it, and becomes `answered` when the Worker accepts the matching answer. The next `greet` returns that answer and removes the offer. Unanswered claims are reopened after 20 seconds, greeter slots expire after 20 seconds without a heartbeat, and peer counts expire after 15 minutes.

#### How the WebRTC connection forms

Browser B creates an `RTCPeerConnection`, makes an offer, and sends the SDP to the Worker. Browser A receives that SDP from `join`, sets it as the remote offer, creates an SDP answer, and submits the answer to `/api/bootstrap/answer`. On B's next `greet`, the Worker returns the answer; B sets it as the remote answer. Both browsers then run ICE connectivity checks using the candidates in the SDP. When ICE connects, the pre-negotiated mesh data channel opens and the browsers attach it to the mesh. The Worker only brokers the offer and answer; it is not in the data-channel path.

`/api/turn` is separate from this bootstrap exchange: the client may request ICE server configuration with its bearer session token when creating game connections. Although `/api/bootstrap/leave` exists, the current `OnlineNode.stop()` path does not call it; an inactive greeter slot instead expires after its heartbeat lease times out.
