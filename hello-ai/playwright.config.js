import { defineConfig } from "@playwright/test";

const viewports = {
  "phone-small": { width: 360, height: 640 },
  phone: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1280, height: 800 }
};

export default defineConfig({
  testDir: "./tests/e2e",
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    browserName: "chromium"
  },
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.02, animations: "disabled" } },
  snapshotPathTemplate: "{testDir}/__screenshots__/{projectName}/{arg}{ext}",
  projects: [
    { name: "functional", testMatch: /game\.spec\.js/ },
    ...Object.entries(viewports).map(([name, viewport]) => ({
      name: `visual-${name}`,
      testMatch: /visual\.spec\.js/,
      use: { viewport, deviceScaleFactor: 1 }
    }))
  ],
  webServer: {
    command: "node tests/e2e/server.js",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI
  }
});
