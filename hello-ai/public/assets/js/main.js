import { createApp } from "./app.js";
import { readConfig } from "./config.js";

createApp({ config: readConfig() });

// Enables the browser's "install app" prompt (see services/install.js). Failure is harmless.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register(new URL("../../sw.js", import.meta.url)).catch(() => {});
}
