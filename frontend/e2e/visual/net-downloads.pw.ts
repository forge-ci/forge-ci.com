import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { netDownloadHistory, netDownloadStatuses } from "../../src/app/fixtures/net-downloads";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import {
  expectViewScreenshots,
  prepareDashboard,
  VISUAL_SCHEMES,
  visualOnly,
} from "../helpers/visual";

test.use({ timezoneId: "UTC", locale: "en-US" });

const DESKTOP = { width: 1280, height: 900 };

/** Hover cards are anchored when they open, so they are captured at desktop width only. */
async function expectHoverScreenshots(page: Page, card: Locator, name: string): Promise<void> {
  for (const colorScheme of VISUAL_SCHEMES) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect(card).toHaveScreenshot(`${name}-desktop-${colorScheme}.png`);
  }
}

test("Network downloads match their baselines: hover cards and the dialog", async ({ page }) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: netDownloadStatuses() }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: netDownloadHistory() }),
  );
  await page.setViewportSize(DESKTOP);
  await page.goto("/");

  const netCard = page.locator("article[data-ui=chart-card][aria-label='Network throughput']");
  const trigger = netCard.getByRole("button", { name: /Top 3/ });
  await expect(trigger).toHaveAttribute("data-active", "");

  // Fleet hover card, from the chart heading.
  await netCard.getByRole("heading", { name: "Network throughput" }).hover();
  const hoverCard = netCard.locator("[data-net='hover-card']");
  await expect(hoverCard.locator("[data-net='dl-item']")).toHaveCount(3);
  await expect(hoverCard).toContainText("+3 more");
  await expectHoverScreenshots(page, hoverCard, "net-downloads-hover");
  await page.mouse.move(0, 0);
  await expect(hoverCard).toBeHidden();

  // One worker's hover card, from the runner summary.
  await page.locator("[data-worker-downloads='dell-jw22zc3']").hover();
  const workerCard = page.locator("[data-net='worker-hover-card']");
  await expect(workerCard.locator("[data-net='dl-item']")).toHaveCount(3);
  await expectHoverScreenshots(page, workerCard, "net-downloads-worker-hover");
  await page.mouse.move(0, 0);
  await expect(workerCard).toBeHidden();

  // The dialog: live rates for the fleet.
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Network downloads" });
  await expect(dialog.locator("[data-net='dl-item']")).toHaveCount(6);
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, dialog, "net-downloads-dialog-live");

  // The dialog: bytes over the window for one host.
  await page.setViewportSize(DESKTOP);
  await dialog.getByRole("button", { name: /Window/ }).click();
  await dialog.getByRole("button", { name: "dell-fsx3mn2" }).click();
  await expect(dialog.locator("[data-net='dl-item']")).toHaveCount(3);
  await expect(dialog).toContainText("Peak");
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, dialog, "net-downloads-dialog-window-host");

  guard.assertNoErrors();
});
