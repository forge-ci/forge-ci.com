import { expect, test } from "@playwright/test";

import type { SlotBreakdown } from "../../src/api";
import { hostHistory, runnerStatuses } from "../../src/app/fixtures/hosts";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

const slots: SlotBreakdown = {
  fleet: [
    { lane: "fastled", busy: 3, queued: 24 },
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

test.use({ timezoneId: "UTC", locale: "en-US" });

test("Runner summary matches its baselines: host loads and the admin droplet details", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  const statuses = runnerStatuses();
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: statuses }));
  await page.route("**/api/utilization/slots", (route) => route.fulfill({ json: slots }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: hostHistory(undefined, statuses) }),
  );
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/");
  const summary = page.locator("#panel-utilization > section[data-ui=card]").first();
  const loads = summary.locator("[data-ui=host-load]");
  await expect(loads).toHaveCount(3);
  await expect(summary.getByRole("heading", { level: 2 })).toContainText("(partial, 1 of 2 hosts)");
  await expect(loads.nth(0)).toContainText("5 / 16 / 8");
  await expect(loads.nth(0)).toContainText("MemAvailable 58.0 GiB");
  const lanePreview = loads.nth(0).locator('[data-slot-preview="dell-fsx3mn2"]');
  await expect(lanePreview).toContainText("3 lanes · fastled 3, forge-ci 2");
  await expect(lanePreview).toContainText("Memory budget");
  await expect(lanePreview).toContainText("GitOps →");
  await expect(loads.nth(0).locator('[data-slot-summary="dell-fsx3mn2"]')).toHaveCount(0);
  await lanePreview.hover();
  const laneSummary = loads.nth(0).locator('[data-slot-summary="dell-fsx3mn2"]');
  await expect(laneSummary.locator('[data-slot-lane="forge-ci"]')).toContainText("Memory budget");
  await expect(laneSummary).toContainText("Click to open GitOps");
  await expect(summary.getByText("24 queued")).toBeVisible();
  await expect(loads.nth(0)).toContainText("Deploy · Draining");
  await expect(loads.nth(0)).toContainText("+2 more in Attestations tab");
  await expect(loads.nth(2)).toContainText("3 / 16");
  await page.mouse.move(0, 0);
  await expect(loads.nth(0).locator('[data-slot-summary="dell-fsx3mn2"]')).toHaveCount(0);
  await expectViewScreenshots(page, summary, "runner-summary");

  await page.setViewportSize(desktop);
  await summary.getByRole("button", { name: "View details" }).click();
  const details = page.getByRole("dialog", { name: "Admin droplet details" });
  await expect(details).toContainText("Failed · forge-prune.service");
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, details, "runner-summary-admin-details");

  guard.assertNoErrors();
});
