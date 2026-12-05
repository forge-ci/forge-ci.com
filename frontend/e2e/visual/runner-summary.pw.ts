import { expect, test } from "@playwright/test";

import { hostHistory, runnerStatuses } from "../../src/app/fixtures/hosts";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test.use({ timezoneId: "UTC", locale: "en-US" });

test("Runner summary matches its baselines: host loads and the admin droplet details", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  const statuses = runnerStatuses();
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: statuses }));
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
  await expect(loads.nth(0)).toContainText("5 / 24");
  await expect(loads.nth(0)).toContainText("Deploy · Draining");
  await expect(loads.nth(0)).toContainText("+2 more in Attestations tab");
  await expect(loads.nth(2)).toContainText("3 / 16");
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, summary, "runner-summary");

  await page.setViewportSize(desktop);
  await summary.getByRole("button", { name: "View details" }).click();
  const details = page.getByRole("dialog", { name: "Admin droplet details" });
  await expect(details).toContainText("Failed · forge-prune.service");
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, details, "runner-summary-admin-details");

  guard.assertNoErrors();
});
