// The "Warnings" tab: one entry per condition, and missing data never reads as fine.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { JANITOR_NOW, janitorSummary } from "../src/app/fixtures/janitor";
import { prepareDashboard } from "./helpers/visual";

async function open(page: Page, summary: unknown = janitorSummary): Promise<void> {
  await prepareDashboard(page, "fixed", JANITOR_NOW);
  await page.route("**/api/janitor", (route) => route.fulfill({ json: summary }));
  await page.goto("/#warnings");
}

const states = [
  ["Host A", "Janitor reporting"],
  ["Host B", "Janitor silent"],
  ["Host C", "Off (planned)"],
  ["Host D", "Unknown"],
] as const;

for (const [host, label] of states) {
  test(`a host reads ${label}`, async ({ page }) => {
    await open(page);
    const card = page.getByRole("listitem", { name: host, exact: true });
    await expect(card.locator("[data-janitor]")).toContainText(label);
  });
}

test("open conditions come first and say what is known", async ({ page }) => {
  await open(page);
  const list = page.getByRole("list", { name: "Open on Host A" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  const layer = list.getByRole("listitem", { name: /layer-3f2a9c/ });
  await expect(layer).toContainText("RAM layer without an owner");
  await expect(layer).toContainText("job 9003");
  await expect(layer).toContainText("10 h ago");
  const other = list.getByRole("listitem", { name: /volume-77/ });
  await expect(other).toContainText("other: leaked_volume");
  await expect(other).toContainText("grim");
  await expect(other.locator("dt:text-is('Size') + dd")).toHaveText("unknown");
  await expect(page.getByRole("tab", { name: "Warnings (3)" })).toBeVisible();
});

test("healed and ended conditions are kept apart", async ({ page }) => {
  await open(page);
  const card = page.getByRole("listitem", { name: "Host A", exact: true });
  await card.getByText("Healed (1)").click();
  await expect(page.getByRole("list", { name: "Healed on Host A" })).toContainText("evict");
  await card.getByText("Ended (1)").click();
  await expect(page.getByRole("list", { name: "Ended on Host A" })).toContainText("layer-11");
});

test("exceptions show their days left", async ({ page }) => {
  await open(page);
  const list = page.getByRole("list", { name: "Exceptions on Host A" });
  await expect(list).toContainText("C2, 8 days left");
});

test("a host without data never reads as fine", async ({ page }) => {
  await open(page);
  const card = page.getByRole("listitem", { name: "Host D", exact: true });
  await expect(card).toContainText("Open conditions: unknown");
  await expect(card).toContainText("Last complete pass: unknown");
  await expect(card).toContainText("Dated exceptions: unknown");
  await expect(card).not.toContainText("No open condition");
});

test("an unreadable list never reads as no open condition", async ({ page }) => {
  const summary = structuredClone(janitorSummary);
  for (const host of summary.hosts) {
    if (host.host !== "dell-a") continue;
    host.conditions = [];
    host.conditions_known = false;
  }
  await open(page, summary);
  const card = page.getByRole("listitem", { name: "Host A", exact: true });
  await expect(card).toContainText("Open conditions: unknown");
});

test("an off host shows how long it has been out of contact", async ({ page }) => {
  await open(page);
  const card = page.getByRole("listitem", { name: "Host C", exact: true });
  await expect(card).toContainText("Out of contact for 8 h");
});

test("no host says so", async ({ page }) => {
  await open(page, { now: JANITOR_NOW, open_conditions: 0, hosts: [] });
  await expect(page.getByText("No host is configured.")).toBeVisible();
  await expect(page.getByRole("tab", { name: "Warnings", exact: true })).toBeVisible();
});

for (const scheme of ["light", "dark"] as const) {
  test(`fits a phone and passes axe (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    await expect(page.getByRole("list", { name: "Open on Host A" })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    const results = await new AxeBuilder({ page }).include('[data-ui="janitor"]').analyze();
    expect(results.violations).toEqual([]);
  });
}
