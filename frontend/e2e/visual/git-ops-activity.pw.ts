import { expect, test } from "@playwright/test";

import { activeJobsFeed, finishedJobsFeed } from "../../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test("Git Ops Jobs activity matches its baselines: queue, By org and finished", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    const status = new URL(route.request().url()).searchParams.get("status");
    return route.fulfill({ json: status === "finished" ? finishedJobsFeed() : activeJobsFeed() });
  });
  const activity = page.locator('[data-ops-region="activity"]');
  const desktop = { width: 1280, height: 900 };

  // By host with a queue: the first three queued jobs and a "show more" button.
  await page.setViewportSize(desktop);
  await page.goto("/#gitops");
  await expect(page.getByRole("button", { name: "Show 2 more queued jobs" })).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, activity, "activity-host-queue");

  // By org: collapsed one-line headers, then every group open.
  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "By org", exact: true }).click();
  await expect(page.locator("details[data-group-key]")).toHaveCount(2);
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, activity, "activity-org-default");
  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(page.getByRole("button", { name: "Collapse all", exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, activity, "activity-org-expanded");

  // Recently finished: one flat table with conclusions.
  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "By host", exact: true }).click();
  await page.getByLabel("Status").selectOption("finished");
  await expect(activity.getByText("cancelled")).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, activity, "activity-finished");

  guard.assertNoErrors();
});
