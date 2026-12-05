import { expect, test } from "@playwright/test";

import { byHostJobsFeed } from "../../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test("Git Ops By host tree matches its baselines collapsed and fully expanded", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: byHostJobsFeed() }),
  );

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#gitops");
  const firstHost = page.getByRole("button", { name: /dell-fsx3mn2/ });
  await expect(firstHost).toHaveAttribute("aria-expanded", "true");
  const tree = page.locator("section", { has: firstHost }).last();

  // Default state: Dell hosts open, organization groups collapsed.
  await expectViewScreenshots(page, tree, "by-host-default");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(page.getByRole("button", { name: "Collapse all", exact: true })).toBeVisible();
  await expect(page.locator("tr[data-parent-repo]").first()).toBeVisible();
  await expectViewScreenshots(page, tree, "by-host-expanded");

  guard.assertNoErrors();
});
