import { TokenBucket } from "../net/limits.js";
import { isSuspiciousText, parseChatMessage, sanitizeChat } from "../net/protocol.js";

/**
 * Human-to-human chat on the "chat" data channel ({ send, close, onmessage, onclose }).
 * Uses the same ChatPanel as the companion bot. Incoming text is validated,
 * rate limited and screened for links and long digit runs (scam protection).
 */
export class PeerChatController {
  constructor({ panel, i18n, now = Date.now, randomId = () => Math.random().toString(36).slice(2, 10) }) {
    this.panel = panel;
    this.i18n = i18n;
    this.randomId = randomId;
    this.incoming = new TokenBucket({ rate: 1, burst: 5, now });
    this.channel = null;
    this.started = false;
    this.recent = [];
  }

  /**
   * Attaches a channel for this game. One controller lives for the whole game, so a reconnect
   * keeps the conversation: the first attach clears the panel and shows the warning, later attaches
   * only add a "reconnected" line (REVIEW §2.5).
   */
  start({ channel, peerName }) {
    const first = !this.started;
    this.started = true;
    this.peerName = peerName;
    this.#detachChannel();
    this.channel = channel;
    if (first) {
      this.panel.clear();
      this.panel.activate();
      this.panel.setForgetVisible(false);
      this.panel.setPersona(peerName);
      this.panel.onSubmit((text) => this.#send(text));
    } else {
      this.#notice(this.i18n.t("onlineReconnected"));
    }
    this.panel.setPending(false);
    channel.onmessage = (raw) => this.#receive(raw);
    channel.onclose = () => {
      if (this.channel !== channel) return;
      this.channel = null;
      this.#notice(this.i18n.t("onlineOpponentLeft"));
      this.panel.setPending(true);
      this.panel.setPresence("disconnected");
    };
    this.panel.setPresence("connected");
    if (first) this.#notice(this.i18n.t("onlineChatWarning"));
  }

  /** The game link dropped: keep the log, stop sending until the next start(). */
  detach() {
    this.#detachChannel();
    this.panel.setPending(true);
  }

  #detachChannel() {
    if (this.channel) {
      this.channel.onmessage = null;
      this.channel.onclose = null;
    }
    this.channel = null;
  }

  /** Opponent link state from the game connection ("connected", "reconnecting", "disconnected"). */
  setPresence(state) {
    this.panel.setPresence(state);
  }

  dispose() {
    this.#detachChannel();
    this.started = false;
    this.panel.setPending(true);
    this.panel.setPresence(null);
  }

  /** What a report would carry: the last few received lines. Nothing is stored or sent here. */
  reportPayload() {
    return { messages: this.recent.slice(-10), at: Date.now() };
  }

  #notice(text) {
    this.panel.addMessage(text, "system");
  }

  #send(text) {
    const clean = sanitizeChat(text);
    if (!clean || !this.channel) return;
    try {
      this.channel.send({ t: "msg", id: this.randomId(), text: clean });
      this.panel.addMessage(clean, "player");
      this.panel.clearInput();
    } catch {
      this.#notice(this.i18n.t("onlineOpponentLeft"));
    }
  }

  #receive(raw) {
    if (!this.incoming.take(1)) return; // flood: drop silently
    const msg = parseChatMessage(raw);
    if (!msg) return;
    this.recent.push(msg.text);
    if (this.recent.length > 20) this.recent.shift();
    this.panel.addMessage(isSuspiciousText(msg.text) ? this.i18n.t("chatFiltered") : msg.text, "computer");
    this.panel.focusIfOpen();
  }
}
