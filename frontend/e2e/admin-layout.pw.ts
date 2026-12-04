import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { METRIC_FIELDS } from "../src/api";
import { mockSampleStream, pushSample } from "./helpers/sample-stream";

const now = 1_800_000_000;
const host = "admin-droplet";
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
  cached?: Parameters<typeof mockSampleStream>[1],
): Promise<void> {
  await page.clock.install({ time: now * 1000 });
  await mockSampleStream(page, cached);
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/hosts", async (route) =>
    route.fulfill({
      headers: { "X-Forge-Stream-Version": "test:0" },
      json: [
        ...["dell-jw22zc3", "dell-fsx3mn2", host].map((id) => ({
          host: { id, label: id === host ? "Admin droplet" : id, role: "runner", location: "test" },
          online: true,
          last_seen: now,
          latest: { ...metrics, ts: now },
          admin_jobs: id === host ? bootstrap : undefined,
        })),
      ],
    }),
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
    const charts = page.locator(".host-card + .charts");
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
