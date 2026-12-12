// Game room WebSocket (WEBSOCKET_SIGNALING_PROPOSAL §6). The server says "something changed"
// and GameRendezvous syncs over REST. Signaling frames (`sig`) travel over the socket both ways;
// REST stays the fallback. Only the reply to `hello` carries a snapshot.

/** Server messages that mean "sync now". `sig` is handled by its own path. */
export const ROOM_NOTICES = new Set(["tail", "peer", "over", "changed"]);

const HELLO_TIMEOUT_MS = 8000;

function parse(data) {
  try {
    const message = JSON.parse(typeof data === "string" ? data : "");
    return message && typeof message === "object" ? message : null;
  } catch {
    return null;
  }
}

export class RoomSocket {
  constructor({ api, WebSocketCtor = globalThis.WebSocket, onMessage = () => {}, onClose = () => {} }) {
    this.api = api;
    this.WebSocketCtor = WebSocketCtor;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.socket = null;
    this.closed = false;
    this.ready = false;
  }

  /** Resolves with the room snapshot (the `state` reply) once the server accepted the seat. */
  connect({ id, seat, secret, cert, haveRev, signalSince }) {
    if (!this.WebSocketCtor) return Promise.reject(new Error("websocket-unavailable"));
    const socket = new this.WebSocketCtor(this.api.websocketUrl(`/api/games/${id}/ws`));
    this.socket = socket;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
        this.close();
      };
      const timer = setTimeout(() => fail(new Error("websocket-timeout")), HELLO_TIMEOUT_MS);

      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ t: "hello", v: 1, seat, secret, cert, haveRev, signalSince }));
      }, { once: true });
      socket.addEventListener("message", (event) => {
        const message = parse(event.data);
        if (!message) return;
        if (!settled) {
          if (message.t !== "state" || !message.snapshot || typeof message.snapshot !== "object") return;
          settled = true;
          this.ready = true;
          clearTimeout(timer);
          resolve(message.snapshot);
          return;
        }
        if (message.t === "sig" || ROOM_NOTICES.has(message.t)) this.onMessage(message);
      });
      socket.addEventListener("error", () => fail(new Error("websocket-failed")));
      socket.addEventListener("close", () => {
        const intentional = this.closed;
        this.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("websocket-closed"));
          return;
        }
        if (!intentional) this.onClose();
      });
    });
  }

  /** Sends one frame on the ready socket. Returns false when it cannot, so the caller can use REST. */
  send(message) {
    const socket = this.socket;
    if (this.closed || !this.ready || !socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** Leaves the room: `bye` lets the server release the seat's presence at once. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      if (socket.readyState === 1) socket.send(JSON.stringify({ t: "bye" }));
    } catch {}
    try {
      socket.close(1000, "done");
    } catch {}
  }
}
