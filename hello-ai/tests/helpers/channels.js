/** Two connected in-memory channels with asynchronous, ordered delivery. */
export function channelPair({ drop = () => false } = {}) {
  const make = () => ({
    onmessage: null, onclose: null, closed: false, peer: null, sent: [],
    get readyState() { return this.closed ? "closed" : "open"; }
  });
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  for (const end of [a, b]) {
    end.send = (message) => {
      if (end.closed) throw new Error("channel closed");
      const copy = JSON.parse(JSON.stringify(message));
      end.sent.push(copy);
      if (drop(copy)) return;
      setImmediate(() => { if (!end.peer.closed && end.peer.onmessage) end.peer.onmessage(copy); });
    };
    end.close = () => {
      if (end.closed) return;
      end.closed = true;
      setImmediate(() => { if (!end.peer.closed) { end.peer.closed = true; if (end.peer.onclose) end.peer.onclose(); } });
    };
  }
  return [a, b];
}
export const tick = () => new Promise((resolve) => setImmediate(resolve));
export const settle = async (n = 4) => { for (let i = 0; i < n; i++) await tick(); };
