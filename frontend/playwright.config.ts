import { defineConfig } from "@playwright/test";

// The gate builds the site once and serves that build; elsewhere this config builds its own.
const prebuilt = process.env["FORGE_PREVIEW_DIR"];
const browserBuild = prebuilt ?? "node_modules/.cache/playwright-dist";
const preview = `npx vite preview --host 127.0.0.1 --port 4176 --strictPort --outDir ${browserBuild}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.pw.ts",
  outputDir: "node_modules/.cache/playwright-results",
  // Screenshot baselines live next to the specs and are rendered in the Docker
  // image only (see e2e/helpers/visual.ts), so the name carries no platform.
  snapshotPathTemplate: "{testDir}/__screenshots__/{testFileName}/{arg}{ext}",
  // The worker count is Playwright's default: half of the CPUs it can see. A build container
  // sees every CPU of its machine and may use only a few of them (Render: 48 seen, about 4
  // usable), so a spec runs several times slower there than on a developer machine. These
  // timeouts only end a spec that hangs. No spec may depend on how fast the machine is.
  timeout: 120_000,
  expect: {
    timeout: 20_000,
    toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: "disabled" },
  },
  use: { baseURL: "http://127.0.0.1:4176" },
  webServer: {
    command:
      prebuilt === undefined ? `npm run build -- --outDir ${browserBuild} && ${preview}` : preview,
    url: "http://127.0.0.1:4176",
  },
});
