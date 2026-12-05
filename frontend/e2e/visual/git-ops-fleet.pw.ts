import { expect, test } from "@playwright/test";

import { fleetPolicy } from "../../src/app/fixtures/fleet";
import { byHostJobsFeed } from "../../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

// Deadlines render in the viewer's time zone.
test.use({ timezoneId: "UTC", locale: "en-US" });

test("Git Ops Fleet policy matches its baselines: table, request form and drain confirmation", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: byHostJobsFeed() }),
  );
  await page.route("**/api/git-ops/fleet", async (route) => route.fulfill({ json: fleetPolicy() }));
  const fleet = page.locator('[data-ops-region="fleet"]');
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/#gitops/fleet");
  await expect(fleet.getByRole("row")).toHaveCount(5);
  await expect(fleet.getByRole("button", { name: "Record request" })).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, fleet, "fleet-default");

  // A drain asks for confirmation before anything is sent.
  await page.setViewportSize(desktop);
  await fleet.locator("form select").first().selectOption("dell-jw22zc3");
  await fleet.getByPlaceholder("Reason (e.g. kernel update)").fill("kernel update");
  await fleet.getByRole("button", { name: "Record request" }).click();
  await expect(fleet.getByRole("alertdialog")).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, fleet, "fleet-confirm-drain");

  // Undo drain needs no deadline.
  await page.setViewportSize(desktop);
  await fleet.getByRole("button", { name: "Cancel" }).click();
  await fleet.locator("form select").nth(1).selectOption("undrain");
  await expect(fleet.locator('input[type="number"]')).toBeHidden();
  await fleet.getByPlaceholder("Reason (e.g. kernel update)").blur();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, fleet, "fleet-undrain");

  guard.assertNoErrors();
});
