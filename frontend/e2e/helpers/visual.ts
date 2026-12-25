import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { FIXTURE_NOW } from "../../src/app/fixtures/git-ops";
import { mockJsonOnlyHistory } from "./telemetry";

/**
 * Screenshots only match inside the Docker image that also gates deploys:
 * fonts and the Chromium build differ on developer machines. The image build
 * sets FORGE_VISUAL=1; locally use `npm run test:visual`.
 */
export function visualOnly(): void {
  test.skip(process.env["FORGE_VISUAL"] !== "1", "Visual baselines run in the Docker image");
}

export const VISUAL_WIDTHS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "mobile", width: 390, height: 844 },
] as const;

export const VISUAL_SCHEMES = ["light", "dark"] as const;

/**
 * Set the clock, silence the live stream and stub the dashboard's boot requests.
 * `fixed` freezes `Date.now()` while timers run; `manual` also stops the timers
 * until the test calls `page.clock.fastForward()`.
 */
export async function prepareDashboard(
  page: Page,
  clock: "fixed" | "manual" = "fixed",
  now: number = FIXTURE_NOW,
): Promise<void> {
  if (clock === "manual") await page.clock.install({ time: now * 1000 });
  else await page.clock.setFixedTime(now * 1000);
  await page.addInitScript(() => {
    class NoopEventSource extends EventTarget {
      close(): void {
        return undefined;
      }
    }
    Object.defineProperty(window, "EventSource", { value: NoopEventSource });
  });
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await mockJsonOnlyHistory(page);
  await page.route("**/api/utilization/slots", (route) =>
    route.fulfill({ json: { hosts: [], fleet: [] } }),
  );
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: [] }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now, hosts: {} } }),
  );
  const empty = { p50: null, p95: null };
  await page.route("**/api/attestation-stats", async (route) =>
    route.fulfill({
      json: {
        version: 1,
        start_unix_ms: (now - 86400) * 1000,
        end_unix_ms: now * 1000,
        completed: 0,
        succeeded: 0,
        failed: 0,
        worker_ms: empty,
        command_ms: empty,
        publication_ms: empty,
        lock_ms: empty,
        preparation_ms: empty,
        postprocessing_ms: empty,
        recent: [],
      },
    }),
  );
  await page.route("**/api/git-ops/fleet**", async (route) =>
    route.fulfill({
      json: {
        always_drain_before_update: true,
        update_deadline_minutes: 90,
        max_request_deadline_minutes: 360,
        signal_policy_hash: "sha256:test",
        hosts: [],
      },
    }),
  );
  await page.route("**/api/git-ops", async (route) =>
    route.fulfill({
      json: { now, actions: { observed_at: now - 8, repositories: [] }, runner_events: [] },
    }),
  );
  await page.route("**/api/artifacts/status", async (route) =>
    route.fulfill({
      json: {
        configured: false,
        reachable: false,
        error: null,
        service_url: null,
        status: "unconfigured",
        alerts: [],
        fetched_at: now,
      },
    }),
  );
}

/**
 * Compare `target` with its baseline at every width and color scheme.
 * Baseline names are `<name>-<width>-<scheme>.png`.
 */
export async function expectViewScreenshots(
  page: Page,
  target: Locator,
  name: string,
): Promise<void> {
  for (const viewport of VISUAL_WIDTHS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const colorScheme of VISUAL_SCHEMES) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expect(target).toHaveScreenshot(`${name}-${viewport.name}-${colorScheme}.png`);
    }
  }
}
