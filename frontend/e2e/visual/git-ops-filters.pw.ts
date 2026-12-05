import { expect, test } from "@playwright/test";

import { activeJobsFeed } from "../../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test("Git Ops filter bar matches its baselines with and without active filters", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: activeJobsFeed() }),
  );
  const filters = page.locator('[data-ops-region="filters"]');
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/#gitops");
  await expect(filters.locator("select").first().locator("option")).toHaveCount(3);
  await expect(filters.getByRole("button", { name: "Clear filters" })).toBeHidden();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, filters, "filters-default");

  // Three active filters and a search: highlighted chips and the Clear button.
  await page.setViewportSize(desktop);
  await filters.locator("select").first().selectOption("forge-ci");
  await filters.locator("select").nth(1).selectOption("forge-ci/soldr");
  await filters.locator("select").nth(3).selectOption("running");
  await filters.getByRole("searchbox").fill("job:linux");
  await expect(filters.getByRole("button", { name: "Clear filters" })).toBeVisible();
  await expect(page).toHaveURL(/q=job/);
  await filters.getByRole("searchbox").blur();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, filters, "filters-active");

  guard.assertNoErrors();
});
