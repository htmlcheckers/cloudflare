/**
 * Wraps the browser's install prompt (Chromium, Edge, Android Chrome). Safari has no
 * programmatic prompt, so canInstall() stays false there and the menu hides the option.
 */
export class InstallService {
  constructor({ win = globalThis.window } = {}) {
    this.win = win;
    this.deferred = null;
    this.listeners = new Set();
    this.installed = isStandalone(win);
    if (win) {
      win.addEventListener("beforeinstallprompt", (event) => {
        event.preventDefault();
        this.deferred = event;
        this.#emit();
      });
      win.addEventListener("appinstalled", () => {
        this.deferred = null;
        this.installed = true;
        this.#emit();
      });
    }
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  canInstall() {
    return !this.installed && this.deferred !== null;
  }

  /** Resolves to "accepted", "dismissed" or "unavailable". Must run inside a user gesture. */
  async install() {
    const prompt = this.deferred;
    if (!prompt) return "unavailable";
    this.deferred = null; // a deferred prompt can only be shown once
    this.#emit();
    try {
      prompt.prompt();
      const { outcome } = await prompt.userChoice;
      return outcome;
    } catch {
      return "unavailable";
    }
  }

  #emit() {
    this.listeners.forEach((listener) => listener(this));
  }
}

function isStandalone(win) {
  return Boolean(win && win.matchMedia && win.matchMedia("(display-mode: standalone)").matches);
}
