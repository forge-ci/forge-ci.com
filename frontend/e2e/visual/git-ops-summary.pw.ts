import { expect, test } from "@playwright/test";

import { activeJobsFeed, degradedJobsFeed } from "../../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test("Git Ops KPI cards and status banner match their baselines", async ({ page }) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  let degraded = false;
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: degraded ? degradedJobsFeed() : activeJobsFeed() }),
  );
  const cards = page.locator('[data-ops-region="kpi"]');
  const status = page.locator('[data-ops-region="status"]');
  const desktop = { width: 1280, height: 900 };

  // Healthy feed: seven cards, none pressed, no banner.
  await page.setViewportSize(desktop);
  await page.goto("/#gitops");
  await expect(cards.getByRole("button")).toHaveCount(7);
  await expect(status).toBeHidden();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, cards, "kpi-default");

  // A pressed card.
  await page.setViewportSize(desktop);
  await cards.getByRole("button", { name: /Running/ }).click();
  await expect(cards.locator('[aria-pressed="true"]')).toHaveCount(1);
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, cards, "kpi-running-pressed");

  // Degraded feed: warning and danger cards, and the stale-repository banner opened.
  degraded = true;
  await page.setViewportSize(desktop);
  await page.goto("/#gitops");
  await expect(status.getByRole("status").first()).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, cards, "kpi-degraded");
  await page.setViewportSize(desktop);
  await status.getByText("Affected repositories (2)").click();
  await expect(status.getByRole("button", { name: "talos-hq/clud" })).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, status, "status-banner-open");

  guard.assertNoErrors();
});
