import { expect, test } from "@playwright/test";

import { artifactCacheStatus } from "../../src/app/fixtures/artifacts";
import { byHostJobsFeed } from "../../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test("Artifact Cache matches its baselines: summary strip, full card and telemetry details", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: byHostJobsFeed() }),
  );
  await page.route("**/api/artifacts/status", async (route) =>
    route.fulfill({ json: artifactCacheStatus() }),
  );
  const desktop = { width: 1280, height: 900 };

  // The summary strip on the Utilization tab.
  await page.setViewportSize(desktop);
  await page.goto("/");
  const summary = page.locator("#artifact-cache-summary");
  await expect(summary).toContainText("2 alerts");
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, summary, "artifact-summary");

  // Its link opens the full card under Git Ops Jobs.
  await page.setViewportSize(desktop);
  await summary.getByRole("button", { name: /Full stats in GitOps/ }).click();
  const card = page.locator("#gitops-artifact-cache");
  await expect(card.getByRole("meter")).toHaveCount(3);
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, card, "artifact-card");

  await page.setViewportSize(desktop);
  await card.getByText("Relay telemetry & last janitor sweep").click();
  await expect(card.getByText("Last janitor sweep", { exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, card, "artifact-card-details");

  guard.assertNoErrors();
});
