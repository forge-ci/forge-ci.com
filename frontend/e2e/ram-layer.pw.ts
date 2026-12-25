// forge-ci.com#247: the RAM write layer per job, host and repository.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { RAM_NOW, ramLayerSummary } from "../src/app/fixtures/ram-layer";
import { prepareDashboard } from "./helpers/visual";

async function open(page: Page, summary: unknown = ramLayerSummary): Promise<void> {
  await prepareDashboard(page, "fixed", RAM_NOW);
  await page.route("**/api/ram-layer", (route) => route.fulfill({ json: summary }));
  await page.goto("/#ram-layer");
}

const states = [
  ["unit tests", "In RAM", "6.1 GB of 8.0 GB"],
  ["lint", "Nearly full", "7.6 GB of 8.0 GB"],
  ["release build", "Spilling over", "2.5 GB spilled to a hard disk"],
  ["integration", "Not using RAM", "Reason: the mount failed"],
  ["docs", "Unknown", "RAM usedunknown"],
] as const;

for (const [name, label, detail] of states) {
  test(`a job reads ${label}`, async ({ page }) => {
    await open(page);
    const card = page.getByRole("listitem", { name: new RegExp(`^${name}`) });
    await expect(card.locator("[data-state]")).toHaveText(new RegExp(`${label}$`));
    await expect(card).toContainText(detail);
  });
}

test("unknown is never shown as zero", async ({ page }) => {
  await open(page);
  const card = page.getByRole("listitem", { name: /^docs/ });
  await expect(card.getByRole("meter")).toHaveCount(0);
  await expect(card).not.toContainText("0 B");
  const silent = page.getByRole("listitem", { name: "Dell JW22ZC3" });
  await expect(silent).toContainText("No current report");
  await expect(silent.locator("dd")).toHaveText(Array.from({ length: 10 }, () => "unknown"));
});

test("a newer host's reason reads as other, with the value", async ({ page }) => {
  const summary = structuredClone(ramLayerSummary);
  for (const job of summary.jobs) {
    if (job.key === "bypassed") job.total.bypass_reason = "some-newer-reason";
  }
  await open(page, summary);
  const card = page.getByRole("listitem", { name: /^integration/ });
  await expect(card).toContainText("Reason: other: some-newer-reason");
});

test("builds waiting for RAM are their own number", async ({ page }) => {
  await open(page);
  const host = page.getByRole("listitem", { name: "Dell FSX3MN2" });
  await expect(host.locator("dt:has-text('Waiting for RAM now') + dd")).toHaveText("3");
  await expect(host.locator("dt:has-text('Skipped RAM today') + dd")).toHaveText("1");
});

test("alerts, the tab label and the repository table", async ({ page }) => {
  await open(page);
  const alerts = page.getByRole("list", { name: "RAM layer alerts" });
  await expect(alerts.getByRole("listitem")).toHaveCount(3);
  await expect(alerts).toContainText("skipped the RAM layer while RAM had room");
  await expect(alerts).toContainText("spilled to a hard disk");
  await expect(page.getByRole("tab", { name: "RAM layer (3)" })).toBeVisible();
  const repos = page.getByRole("table", { name: "RAM layer by repository" });
  await expect(repos.getByRole("row", { name: /widgets/ })).toContainText("1 of 3");
  await expect(repos.getByRole("row", { name: /unmeasured/ })).toContainText("unknown");
});

test("no data yet says so and shows no numbers", async ({ page }) => {
  await open(page, { now: RAM_NOW, hosts: [], jobs: [], repos: [], alerts: [] });
  await expect(page.getByText("No job has reported its RAM layer yet")).toBeVisible();
  await expect(page.getByRole("meter")).toHaveCount(0);
});

for (const scheme of ["light", "dark"] as const) {
  test(`fits a phone and passes axe (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    await expect(page.getByRole("listitem", { name: /^unit tests/ })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    const results = await new AxeBuilder({ page }).include('[data-ui="ram-layer"]').analyze();
    expect(results.violations).toEqual([]);
    const shots = process.env["RAM_LAYER_SHOTS"];
    if (shots !== undefined) {
      await page.screenshot({ path: `${shots}/ram-layer-phone-${scheme}.png`, fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: `${shots}/ram-layer-desktop-${scheme}.png`, fullPage: true });
    }
  });
}
