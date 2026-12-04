import { defineConfig } from "@playwright/test";

const browserBuild = "node_modules/.cache/playwright-dist";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.pw.ts",
  outputDir: "node_modules/.cache/playwright-results",
  use: { baseURL: "http://127.0.0.1:4176" },
  webServer: {
    command:
      `npm run build -- --outDir ${browserBuild} && ` +
      `npx vite preview --host 127.0.0.1 --port 4176 --strictPort --outDir ${browserBuild}`,
    url: "http://127.0.0.1:4176",
  },
});
