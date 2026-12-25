import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { METRIC_FIELDS } from "../src/api";
import { dashboardInventory as inventory, r640Host } from "../src/app/fixtures/hosts";
import { mockSampleStream, pushSample } from "./helpers/sample-stream";
import { mockJsonOnlyHistory } from "./helpers/telemetry";

const now = 1_800_000_000;
const host = "admin-droplet";
const runner = r640Host.id;
const metrics = Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1]));

function snapshot(observedAt: number, busy: number): Record<string, unknown> {
  return {
    observed_at: observedAt,
    quick_busy: busy,
    quick_online: 16,
    units: Array.from({ length: 32 }, (_, index) => ({
      name: `forge-detailed-admin-job-${String(index)}.service`,
      oneshot: false,
      active: "active",
      sub: "running",
      last_run: { finished_at: now, duration_s: 1, result: "success", exit_status: 0 },
    })),
  };
}

async function setup(
  page: Page,
  bootstrap?: ReturnType<typeof snapshot>,
  cached?: Parameters<typeof mockSampleStream>[2],
  withRunnerCounts = false,
): Promise<void> {
  await page.clock.install({ time: now * 1000 });
  // Admin-only clock advances must not also expire a runner count and rewrap the heading.
  const hosts = inventory.map((info, index) => ({
    host: info,
    online: true,
    last_seen: now,
    latest: {
      ...metrics,
      ts: now,
      ...(withRunnerCounts ? { gh_jobs_running: index + 1, gh_jobs_updated_at: now } : {}),
    },
    admin_jobs: info.id === host ? bootstrap : undefined,
  }));
  await mockSampleStream(page, hosts, cached);
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await mockJsonOnlyHistory(page);
  await page.route("**/api/hosts", (route) =>
    route.fulfill({ json: hosts, headers: { "X-Forge-Stream-Version": "test:0" } }),
  );
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({
      headers: { "X-Forge-Stream-Version": "test:0" },
      json: {
        now,
        hosts: {
          [host]: {
            ts: [now],
            columns: Object.fromEntries(METRIC_FIELDS.map((field) => [field, [1]])),
          },
        },
      },
    }),
  );
  await Promise.all([page.waitForResponse(/\/api\/hosts$/), page.goto("/")]);
  await expect(page.getByRole("heading", { name: "Admin droplet" })).toBeVisible();
}

async function push(page: Page, ts: number, jobs?: ReturnType<typeof snapshot>): Promise<void> {
  await pushSample(page, { host, sample: { ...metrics, ts, admin_jobs: jobs } });
  await page.clock.runFor(5000);
}

for (const width of [1280, 390]) {
  test(`admin updates keep the charts in place at ${String(width)}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await setup(page);
    const charts = page.locator("[data-ui=card] + [data-ui=charts]");
    const chartTop = await charts.evaluate((element) => element.getBoundingClientRect().top);
    await push(page, now + 1, snapshot(now, 2));
    expect(await charts.evaluate((element) => element.getBoundingClientRect().top)).toBe(chartTop);
    await expect(page.getByText("2 / 16")).toBeVisible();

    await push(page, now + 5);
    await expect(page.getByText("2 / 16")).toBeVisible();
    await page.clock.runFor(15_000);
    await expect(page.getByText(/Stale ·/)).toBeVisible();
    expect(await charts.evaluate((element) => element.getBoundingClientRect().top)).toBe(chartTop);

    await push(page, now + 25, snapshot(now + 1000, 9));
    await expect(page.getByText("2 / 16")).toBeVisible();
    await push(page, now + 30, snapshot(now + 30, 3));
    await push(page, now + 35, snapshot(now + 20, 1));
    await expect(page.getByText("3 / 16")).toBeVisible();
    await expect(page.getByText(/Stale ·/)).toHaveCount(0);
    expect(await charts.evaluate((element) => element.getBoundingClientRect().top)).toBe(chartTop);

    const documentTop = async (): Promise<number> =>
      charts.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
    const beforeOpening = await documentTop();
    await page.getByText("View details").click();
    expect(await documentTop()).toBe(beforeOpening);
    await expect(page.getByText("Last runs")).toBeVisible();
    await push(page, now + 40, snapshot(now + 40, 4));
    await expect(page.getByText("Last runs")).toBeVisible();
    expect(await documentTop()).toBe(beforeOpening);

    await page.keyboard.press("Escape");
    await expect(page.getByText("Last runs")).toBeHidden();
    expect(await documentTop()).toBe(beforeOpening);
    await expect(page.getByRole("button", { name: "View details" })).toBeFocused();

    await page.getByRole("button", { name: "View details" }).click();
    await page.getByRole("button", { name: "Close details" }).click();
    await expect(page.getByText("Last runs")).toBeHidden();
    expect(await documentTop()).toBe(beforeOpening);
  });
}

test("bootstrap restores the latest known admin snapshot after reload", async ({ page }) => {
  await setup(page, snapshot(now - 25, 2));
  await Promise.all([page.waitForResponse(/\/api\/hosts$/), page.reload()]);
  await expect(page.getByText("2 / 16")).toBeVisible();
  await expect(page.getByText(/Stale ·/)).toBeVisible();
});

test("renders an admin update cached before the browser subscribes", async ({ page }) => {
  await setup(page, snapshot(now - 5, 1), {
    host,
    sample: { ...metrics, ts: now, admin_jobs: snapshot(now, 7) },
  });
  await expect(page.getByText("7 / 16")).toBeVisible();
});

for (const width of [1280, 390]) {
  test(`the four-host inventory fits and counts only Dell jobs at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await setup(page, undefined, undefined, true);
    const labels = inventory.map(({ label }) => label);
    await expect(page.locator("[data-host-load-head] h3")).toHaveText(labels);
    await expect(
      page.getByRole("heading", {
        name: "GitHub Actions jobs running on Dell runners: 7",
        exact: true,
      }),
    ).toBeVisible();
    const legend = page.getByRole("article", { name: "CPU busy time" }).locator("[data-ui=legend]");
    await expect(legend.locator("li")).toHaveText(labels);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      const colors = await legend
        .locator("li span:first-child")
        .evaluateAll((items) => items.map((item) => getComputedStyle(item).backgroundColor));
      expect(new Set(colors).size).toBe(inventory.length);
      expect(colors).not.toContain("rgba(0, 0, 0, 0)");
    }
    expect(
      await legend.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth,
      ),
    ).toBe(true);
    await page.getByRole("tab", { name: "Block devices" }).click();
    const picker = page.getByLabel("Device host");
    await expect(picker.locator("option")).toHaveText(labels);
    await expect(picker).toHaveValue("dell-fsx3mn2");
    await picker.selectOption(runner);
    await expect(picker).toHaveValue(runner);
    await page.getByRole("tab", { name: "Hosts", exact: true }).click();
    await expect(page.locator("#panel-hosts article")).toHaveCount(inventory.length);
    await expect(page.getByRole("heading", { name: runner })).toBeVisible();
  });
}
