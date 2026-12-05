import { defineConfig } from "@playwright/test";

const browserBuild = "node_modules/.cache/playwright-dist";

// This spec measures real event-loop delay, so other browsers on the same
// machine make it fail. It runs alone, before everything else.
const timingSpec = /responsiveness\.pw\.ts$/;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.pw.ts",
  projects: [
    { name: "timing", testMatch: timingSpec },
    { name: "main", testIgnore: timingSpec, dependencies: ["timing"] },
  ],
  outputDir: "node_modules/.cache/playwright-results",
  // Screenshot baselines live next to the specs and are rendered in the Docker
  // image only (see e2e/helpers/visual.ts), so the name carries no platform.
  snapshotPathTemplate: "{testDir}/__screenshots__/{testFileName}/{arg}{ext}",
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: "disabled" } },
  use: { baseURL: "http://127.0.0.1:4176" },
  webServer: {
    command:
      `npm run build -- --outDir ${browserBuild} && ` +
      `npx vite preview --host 127.0.0.1 --port 4176 --strictPort --outDir ${browserBuild}`,
    url: "http://127.0.0.1:4176",
  },
});
