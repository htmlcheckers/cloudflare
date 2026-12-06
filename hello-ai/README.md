# HELLO AI - a checkers game hosted via cloudflare


## Development method
Vibe coding

## run locally
node scripts/gen-keys.mjs
npx wrangler dev --var "ALLOWED_ORIGINS:" --ip 0.0.0.0


## run locally
npx wrangler deploy

## test
npm test

## Architecture

### Protocol

Online play uses three different communication paths. Today's live server does not receive moves or chat messages; under the confirmed resumable-games roadmap (`docs/persistence-decisions.md`), a per-game Durable Object (`GameRoom`) adds flexible store-and-forward move persistence (never peer chat).

```mermaid
flowchart LR
  Browser1[Browser A] -->|HTTPS API| Worker[Cloudflare Worker]
  Browser1 <-->|WebRTC data channels| Browser2[Browser B]
  Browser1 <-->|Lobby and game gossip| Browser3[Other browsers]
  Worker -->|Durable Object| Bootstrap[Bootstrap greeters]
```

1. **Start a session.** The browser asks `GET /api/keys` for the server's public certificate key, then creates a temporary signing and encryption key pair. `POST /api/session` validates the keys and, when configured, a Turnstile token. The Worker returns a short-lived session token, a membership certificate, and the shard name.
2. **Find the mesh.** The browser uses `POST /api/bootstrap/join` to obtain up to two WebRTC offers from rotating greeter peers. It answers those offers and reports the answers with `POST /api/bootstrap/answer`. It periodically sends `POST /api/bootstrap/greet` while acting as a greeter, and `POST /api/bootstrap/leave` when it stops.
3. **Build the lobby mesh.** Peers authenticate with membership certificates over direct WebRTC data channels. They exchange signed presence records that list open public games. If records arrive over an eager/lazy gossip link, anti-entropy digests and shuffles repair missing or stale information. Private invite links are also carried by the mesh; they contain the host certificate, game ID, and secret.
4. **Open a game.** The host publishes a game listing. A guest asks the host through an encrypted, routed WebRTC signal. The signal creates a separate direct game connection with two ordered data channels: `game` for protocol messages and `chat` for peer chat. The host and guest exchange and validate moves locally, while game state is checked for desynchronization.
5. **Keep and leave.** While waiting, the browser refreshes its presence and re-anchors to the bootstrap service periodically. While playing, it becomes a leaf peer, keeps fewer links, and stops forwarding and greeting traffic. Closing or leaving the game withdraws the listing.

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

The bootstrap APIs and `/chat` use HTTPS. Online game discovery and play use WebRTC data channels, not WebSockets. Mesh gossip and routed signaling are certificate-authenticated and encrypted; the server's bootstrap Durable Object is deliberately ephemeral and does not store listings, moves, or chat (planned resumable/async games in `RESUMABLE_GAMES_PLAN.md` will store move logs in a separate `GameRoom` Durable Object with flexible sync/retention and local-storage merge reconciliation, while keeping peer chat unstored).