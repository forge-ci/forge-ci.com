import { expect, test } from "@playwright/test";

import { auditFeed } from "../../src/app/fixtures/audit";
import { byHostJobsFeed } from "../../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

// Event times render in the viewer's time zone.
test.use({ timezoneId: "UTC", locale: "en-US" });

test("Git Ops Audit matches its baselines: repository metrics, events and a filtered view", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: byHostJobsFeed() }),
  );
  await page.route("**/api/git-ops", async (route) => route.fulfill({ json: auditFeed() }));
  const audit = page.locator('[data-ops-region="audit"]');
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/#gitops/audit");
  await expect(audit.getByRole("button", { name: "Show all 34" })).toBeVisible();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, audit, "audit-default");

  // A filter that matches one repository and its events; the footer goes away.
  await page.setViewportSize(desktop);
  await audit.getByRole("searchbox").fill("talos");
  await expect(audit.locator("section").first().locator("tbody tr")).toHaveCount(1);
  await expect(audit.getByRole("button", { name: /^Show/ })).toHaveCount(0);
  await audit.getByRole("searchbox").blur();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, audit, "audit-filtered");

  // A filter that matches nothing.
  await page.setViewportSize(desktop);
  await audit.getByRole("searchbox").fill("no-such-thing");
  await expect(audit.getByText("No runner events match the current filter.")).toBeVisible();
  await audit.getByRole("searchbox").blur();
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, audit, "audit-empty");

  guard.assertNoErrors();
});
