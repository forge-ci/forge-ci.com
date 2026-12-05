import { expect, test } from "@playwright/test";

import { hostHistory, hostStatuses } from "../../src/app/fixtures/hosts";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test("Hosts tab matches its baselines: host cards and the latest-values table", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: hostStatuses() }));
  await page.route("**/api/history?**", async (route) => route.fulfill({ json: hostHistory() }));
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/");
  await page.getByRole("tab", { name: "Hosts", exact: true }).click();
  const panel = page.locator("#panel-hosts");
  const cards = panel.locator("[data-ui=card]");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText("Live");
  await expect(cards.nth(0)).toContainText("Disk janitor");
  await expect(cards.nth(1)).toContainText("Silent for");
  await expect(cards.nth(2)).toContainText("No data yet");
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, panel, "hosts");

  await page.setViewportSize(desktop);
  await panel.getByText("Latest values as a table").click();
  await expect(panel.locator("details[data-ui=table-view] tbody tr")).toHaveCount(3);
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, panel.locator("details[data-ui=table-view]"), "hosts-table");

  // At phone width the table scrolls inside its card; the page does not.
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
  const region = panel.getByRole("region", { name: "Latest values per host" });
  expect(await region.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  guard.assertNoErrors();
});
