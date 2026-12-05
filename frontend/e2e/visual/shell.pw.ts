import { expect, test } from "@playwright/test";

import { activeJobsFeed } from "../../src/app/fixtures/git-ops";
import { netDownloadHistory, netDownloadStatuses } from "../../src/app/fixtures/net-downloads";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test.use({ timezoneId: "UTC", locale: "en-US" });

const DESKTOP = { width: 1280, height: 900 };

test("Dashboard shell matches its baselines: header, tabs, window, chart heads and footer", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: netDownloadStatuses() }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: netDownloadHistory() }),
  );
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: activeJobsFeed() }),
  );
  await page.setViewportSize(DESKTOP);
  await page.goto("/");

  const cpuCard = page.locator("article.chart-card[aria-label='CPU busy time']");
  const netCard = page.locator("article.chart-card[aria-label='Network throughput']");
  await expect(cpuCard.locator(".legend li")).toHaveCount(3);
  await expect(netCard.getByRole("button", { name: /Top 3/ })).toHaveAttribute("data-active", "");
  await page.mouse.move(0, 0);

  await expectViewScreenshots(page, page.locator("header.top"), "shell-header");
  await expectViewScreenshots(page, page.locator("nav.dashboard-nav").first(), "shell-tabs");
  await expectViewScreenshots(page, page.locator(".controls"), "shell-window");
  await expectViewScreenshots(page, cpuCard.locator(".chart-head"), "shell-chart-head-cpu");
  await expectViewScreenshots(page, netCard.locator(".chart-head"), "shell-chart-head-net");
  await expectViewScreenshots(page, page.locator("#app > footer"), "shell-footer");

  // The CPU timing drawer's own heading.
  await page.setViewportSize(DESKTOP);
  await cpuCard.getByRole("button", { name: /Timing details/ }).click();
  const drawerHead = page.locator("#cpu-timing-drawer .cpu-timing-drawer-head");
  await expect(drawerHead).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, drawerHead, "shell-cpu-drawer-head");

  // GitOps sub-tabs with the GitHub sync pill.
  await page.setViewportSize(DESKTOP);
  await page.getByRole("tab", { name: "GitOps", exact: true }).click();
  const subNav = page.locator("#panel-git-ops nav.dashboard-nav");
  await expect(subNav).toContainText("GitHub sync");
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, subNav, "shell-gitops-tabs");

  guard.assertNoErrors();
});
