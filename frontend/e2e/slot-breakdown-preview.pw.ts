import { expect, test } from "@playwright/test";

import type { SlotBreakdown } from "../src/api";
import { hostHistory, runnerStatuses } from "../src/app/fixtures/hosts";
import {
  assertAxeClean,
  assertZeroHorizontalOverflow,
  attachConsoleErrorGuard,
} from "./helpers/invariants";
import { prepareDashboard } from "./helpers/visual";

const slots: SlotBreakdown = {
  fleet: [
    { lane: "fastled", busy: 3, queued: 4 },
    { lane: "forge-ci", busy: 2, queued: 6 },
    { lane: "twp", busy: null, queued: null },
  ],
  hosts: [
    {
      host: "dell-fsx3mn2",
      dynamic_cap: 16,
      busy: 5,
      starting: 1,
      idle: 1,
      free: 9,
      static: { lane: "twp", cap: 8, busy: null },
      mem_available_bytes: 58 * 2 ** 30,
      memory_psi_pct: 0.2,
      io_psi_pct: 0.3,
      lanes: [
        {
          lane: "fastled",
          cap: 8,
          busy: 3,
          starting: 1,
          idle: 1,
          free: 3,
          queued: 3,
          room: 3,
          blocked: 0,
          blocked_reason: null,
        },
        {
          lane: "forge-ci",
          cap: 8,
          busy: 2,
          starting: 0,
          idle: 0,
          free: 6,
          queued: 2,
          room: 2,
          blocked: 2,
          blocked_reason: "Memory budget",
        },
      ],
    },
  ],
};

test("host lane preview stays one line, pops up details on hover, and opens GitOps on click", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  const statuses = runnerStatuses();
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: statuses }));
  await page.route("**/api/utilization/slots", (route) => route.fulfill({ json: slots }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: hostHistory(undefined, statuses) }),
  );
  await page.route("**/api/git-ops/jobs**", async (route) =>
    route.fulfill({
      json: {
        observed_at: 1_800_000_000,
        now: 1_800_000_000,
        repositories: ["forge-ci/soldr"],
        limited_repositories: [],
        hosts: [],
        host_options: ["dell-fsx3mn2"],
        summary: {
          running: 0,
          dell: 0,
          hosted: 0,
          other: 0,
          queued: 0,
          stale_running: 0,
          stale_queued: 0,
          oldest_wait_s: null,
          wait_p50_s: null,
          wait_p95_s: null,
          runtime_p50_s: null,
          runtime_p95_s: null,
          over_typical: 0,
        },
        filtered_summary: null,
        jobs: [],
        completions: [],
      },
    }),
  );

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");

  const preview = page.locator('[data-slot-preview="dell-fsx3mn2"]');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("3 lanes · fastled 3, forge-ci 2");
  await expect(preview).toContainText("Memory budget");
  await expect(preview).toContainText("GitOps →");

  // One-liner check: single compact bar, not a tall expanded panel.
  const box = await preview.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.height ?? 999).toBeLessThan(44);

  const charts = page.locator("#panel-utilization > [data-ui=charts]");
  const chartTopBefore = await charts.evaluate((el) => el.getBoundingClientRect().top);

  const summary = page.locator('[data-slot-summary="dell-fsx3mn2"]');
  await expect(summary).toHaveCount(0);

  await assertZeroHorizontalOverflow(page, "utilization lane preview desktop");
  await assertAxeClean(page, '[data-slot-preview-wrap="dell-fsx3mn2"]');

  // Hover opens the floating summary without shifting the charts below.
  await preview.hover();
  await expect(summary).toBeVisible();
  await expect(summary.locator('[data-slot-lane="fastled"]')).toContainText("3 busy");
  await expect(summary.locator('[data-slot-lane="forge-ci"]')).toContainText("Memory budget");
  await expect(summary.locator("[data-slot-summary-foot]")).toContainText("Click to open GitOps");

  const chartTopDuringHover = await charts.evaluate((el) => el.getBoundingClientRect().top);
  expect(chartTopDuringHover).toBe(chartTopBefore);

  await assertZeroHorizontalOverflow(page, "utilization lane summary popup desktop");
  await assertAxeClean(page, '[data-slot-preview-wrap="dell-fsx3mn2"]');

  // Escape dismisses the hover summary.
  await page.keyboard.press("Escape");
  await expect(summary).toHaveCount(0);

  // Mobile check: still zero horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await assertZeroHorizontalOverflow(page, "utilization lane preview mobile");

  // Click forwards to GitOps page.
  await page.setViewportSize({ width: 1280, height: 900 });
  await preview.click();
  await expect(page).toHaveURL(/#gitops$/);
  await expect(page.locator("#tab-git-ops")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#panel-git-ops")).toBeVisible();

  guard.assertNoErrors();
});
