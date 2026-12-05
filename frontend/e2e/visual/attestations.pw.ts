import { expect, test } from "@playwright/test";

import { attestationHosts, attestationStats } from "../../src/app/fixtures/attestations";
import { hostHistory } from "../../src/app/fixtures/hosts";
import { attachConsoleErrorGuard } from "../helpers/invariants";
import { expectViewScreenshots, prepareDashboard, visualOnly } from "../helpers/visual";

test.use({ timezoneId: "UTC", locale: "en-US" });

test("Attestations tab matches its baselines: summary, tables and open inspectors", async ({
  page,
}) => {
  visualOnly();
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  const statuses = attestationHosts();
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: statuses }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: hostHistory(undefined, statuses) }),
  );
  await page.route("**/api/attestation-stats", async (route) =>
    route.fulfill({ json: attestationStats() }),
  );
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/");
  await page.getByRole("tab", { name: "Attestations", exact: true }).click();
  const panel = page.locator("#panel-attestations");
  await expect(panel.locator("[data-attest='verdict']")).toBeVisible();
  await expect(panel.locator("[data-attest='cards'] [data-ui=stat]")).toHaveCount(6);
  await expect(panel.getByRole("heading", { name: "Active attestations (2)" })).toBeVisible();
  await expect(panel.locator("[data-attest='fault-row']")).toHaveCount(1);
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, panel, "attestations");

  // Open one running and one completed attestation.
  await page.setViewportSize(desktop);
  await panel.locator('[data-attest-row^="active:"] [data-attest="inspect"]').first().click();
  await panel.locator('[data-attest-row^="recent:"] [data-attest="inspect"]').nth(2).click();
  await expect(panel.locator("[data-attest='inspector']")).toHaveCount(2);
  // A row with no captured output says so once, not in the header and the body.
  await expect(panel.getByText(/No stdout\/stderr ring-buffer snapshot/)).toHaveCount(1);
  await page.mouse.move(0, 0);
  await expectViewScreenshots(page, panel, "attestations-inspectors");

  guard.assertNoErrors();
});
