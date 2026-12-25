import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { METRIC_FIELDS } from "../src/api";
import { mockJsonOnlyHistory } from "./helpers/telemetry";

const now = 1_800_000_000;

interface WireResource {
  readonly resource: string;
  readonly rx_bps: number;
  readonly cached_bps?: number;
  readonly requests?: number;
  readonly source?: string;
}

function baseMetrics(netRx: number, netTx: number, cpu = 48): Record<string, number> {
  return {
    ...Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1])),
    cpu_pct: cpu,
    cpu_count: 64,
    load1: 18.4,
    mem_total_bytes: 128 * 2 ** 30,
    mem_used_bytes: 72 * 2 ** 30,
    net_rx_bps: netRx,
    net_tx_bps: netTx,
    disk_read_bps: 4_200_000,
    disk_write_bps: 12_800_000,
    uptime_s: 86_400,
  };
}

function seriesFor(
  hostId: string,
  points: readonly { ts: number; rx: number; tx: number; resources?: readonly WireResource[] }[],
): { ts: number[]; columns: Record<string, number[]>; diagnostics: unknown[] } {
  const columns: Record<string, number[]> = Object.fromEntries(
    METRIC_FIELDS.map((field) => [field, []]),
  );
  const ts: number[] = [];
  const diagnostics: unknown[] = [];
  for (const pt of points) {
    ts.push(pt.ts);
    const m = baseMetrics(pt.rx, pt.tx, hostId === "dell-jw22zc3" ? 64 : 42);
    for (const field of METRIC_FIELDS) {
      columns[field]?.push(m[field] ?? 0);
    }
    diagnostics.push(
      pt.resources === undefined ? null : { devices: {}, net_resources: pt.resources },
    );
  }
  return { ts, columns, diagnostics };
}

async function setupDashboard(
  page: Page,
  mode: "active" | "quiet-fallback" | "unavailable" = "active",
): Promise<void> {
  await page.clock.install({ time: now * 1000 });
  await page.addInitScript(() => {
    class TestStream extends EventTarget {
      close(): void {
        // No network connection to close.
      }
    }
    Object.defineProperty(window, "EventSource", { value: TestStream });
  });

  const liveJwResources: WireResource[] = [
    {
      resource: "crates.io",
      rx_bps: 18_400_000,
      cached_bps: 4_200_000,
      requests: 34,
      source: "url-cache",
    },
    {
      resource: "github.com/forge-ci/soldr",
      rx_bps: 11_600_000,
      cached_bps: 0,
      requests: 4,
      source: "snapshot",
    },
    {
      resource: "pypi.org",
      rx_bps: 3_100_000,
      cached_bps: 14_800_000,
      requests: 19,
      source: "url-cache",
    },
    {
      resource: "static.rust-lang.org",
      rx_bps: 1_900_000,
      cached_bps: 0,
      requests: 2,
      source: "url-cache",
    },
  ];
  const liveFsxResources: WireResource[] = [
    {
      resource: "crates.io",
      rx_bps: 6_200_000,
      cached_bps: 1_800_000,
      requests: 12,
      source: "url-cache",
    },
    {
      resource: "archive.ubuntu.com",
      rx_bps: 14_500_000,
      cached_bps: 0,
      requests: 22,
      source: "apt-cache",
    },
    {
      resource: "actions-cache",
      rx_bps: 950_000,
      cached_bps: 0,
      requests: 3,
      source: "actions-cache",
    },
  ];

  const timestamps = Array.from({ length: 18 }, (_, i) => now - (17 - i) * 5);
  const jwPoints = timestamps.map((t, i) => {
    const spike = i >= 12;
    const rx = mode === "active" ? (spike ? 35_000_000 : 12_000_000) : spike ? 600_000 : 18_000_000;
    const resources =
      mode === "unavailable"
        ? undefined
        : mode === "active"
          ? liveJwResources
          : i < 10
            ? [
                {
                  resource: "github.com/releases",
                  rx_bps: 16_200_000,
                  cached_bps: 0,
                  requests: 3,
                  source: "url-cache",
                },
              ]
            : [];
    return { ts: t, rx, tx: 1_200_000, ...(resources === undefined ? {} : { resources }) };
  });
  const fsxPoints = timestamps.map((t, i) => {
    const rx = mode === "active" ? 21_650_000 : 400_000;
    const resources =
      mode === "unavailable" ? undefined : mode === "active" ? liveFsxResources : i < 10 ? [] : [];
    return { ts: t, rx, tx: 900_000, ...(resources === undefined ? {} : { resources }) };
  });
  const adminPoints = timestamps.map((t) => ({ ts: t, rx: 1_400_000, tx: 600_000 }));

  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await mockJsonOnlyHistory(page);
  await page.route("**/api/hosts", async (route) =>
    route.fulfill({
      json: [
        {
          host: {
            id: "dell-jw22zc3",
            label: "dell-jw22zc3",
            role: "Dell VxRail E640 runner pool",
            location: "on-prem",
          },
          online: true,
          last_seen: now,
          latest: {
            ...baseMetrics(35_000_000, 1_200_000, 64),
            ts: now,
            gh_jobs_running: 6,
            gh_jobs_updated_at: now - 1,
            gh_runner_slots: 10,
            gh_runner_slots_updated_at: now - 1,
            ...(mode === "unavailable"
              ? {}
              : {
                  diagnostics: {
                    devices: {},
                    net_resources: mode === "active" ? liveJwResources : [],
                  },
                }),
          },
        },
        {
          host: {
            id: "dell-fsx3mn2",
            label: "dell-fsx3mn2",
            role: "Dell VxRail E640 runner pool",
            location: "on-prem",
          },
          online: true,
          last_seen: now,
          latest: {
            ...baseMetrics(21_650_000, 900_000, 42),
            ts: now,
            gh_jobs_running: 4,
            gh_jobs_updated_at: now - 1,
            gh_runner_slots: 10,
            gh_runner_slots_updated_at: now - 1,
            ...(mode === "unavailable"
              ? {}
              : {
                  diagnostics: {
                    devices: {},
                    net_resources: mode === "active" ? liveFsxResources : [],
                  },
                }),
          },
        },
        {
          host: {
            id: "admin-droplet",
            label: "Admin droplet",
            role: "DigitalOcean droplet",
            location: "nyc1",
          },
          online: true,
          last_seen: now,
          latest: { ...baseMetrics(1_400_000, 600_000, 14), ts: now },
        },
      ],
    }),
  );
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({
      json: {
        now,
        seconds: 900,
        hosts: {
          "dell-jw22zc3": seriesFor("dell-jw22zc3", jwPoints),
          "dell-fsx3mn2": seriesFor("dell-fsx3mn2", fsxPoints),
          "admin-droplet": seriesFor("admin-droplet", adminPoints),
        },
      },
    }),
  );

  await Promise.all([page.waitForResponse(/\/api\/history\?/), page.goto("/")]);
  await expect(page.getByRole("heading", { name: "Network throughput" })).toBeVisible();
}

test("hovering Network throughput reveals top 3 downloads, chart hover shows point breakdown, and click pins full popover", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  await setupDashboard(page, "active");

  const netCard = page.locator("article[data-ui=chart-card][aria-label='Network throughput']");
  const cardDocumentTop = async (): Promise<number> =>
    netCard.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
  const cardTopBefore = await cardDocumentTop();

  // 1. Hovering the Network throughput heading opens the passive Top 3 hover card after anti-strobe delay
  const heading = netCard.getByRole("heading", { name: "Network throughput" });
  await heading.hover();
  await page.clock.runFor(200);

  const hoverCard = netCard.locator("[data-net='hover-card']");
  await expect(hoverCard).toBeVisible();
  const hoverItems = hoverCard.locator("[data-net='dl-item']");
  await expect(hoverItems).toHaveCount(3);
  await expect(hoverItems.nth(0)).toContainText("crates.io");
  await expect(hoverItems.nth(0)).toContainText("24.6 MB/s");
  await expect(hoverItems.nth(1)).toContainText("archive.ubuntu.com");
  await expect(hoverItems.nth(1)).toContainText("14.5 MB/s");
  await expect(hoverItems.nth(2)).toContainText("github.com/forge-ci/soldr");
  await expect(hoverItems.nth(2)).toContainText("11.6 MB/s");
  await expect(hoverCard).toContainText("+3 more");
  expect(await cardDocumentTop()).toBe(cardTopBefore);

  // 2. Hovering the Network throughput chart canvas hides the header hover card and shows Top 3 in crosshair tooltip
  const plotOver = netCard.locator(".u-over");
  await plotOver.scrollIntoViewIfNeeded();
  const box = await plotOver.boundingBox();
  expect(box).not.toBeNull();
  if (box !== null) {
    await plotOver.hover({
      position: { x: Math.max(8, Math.round(box.width - 14)), y: Math.round(box.height * 0.5) },
    });
  }
  await page.clock.runFor(200);
  const chartTooltip = netCard.locator("[data-tooltip]");
  await expect(chartTooltip).toBeVisible();
  await expect(hoverCard).toBeHidden();
  await expect(chartTooltip.locator("[data-tip='net-section']")).toBeVisible();
  await expect(chartTooltip.locator("[data-tip='net-row']")).toHaveCount(3);
  await expect(chartTooltip.locator("[data-tip='net-row']").nth(0)).toContainText("crates.io");
  await expect(chartTooltip.locator("[data-tip='net-more']")).toContainText("+3 more");

  // 3. Clicking the Top downloads trigger pins the interactive popover dialog with all 6 resources
  const trigger = netCard.getByRole("button", { name: /Top 3/ });
  await trigger.click();
  const popover = page.getByRole("dialog", { name: "Network downloads" });
  await expect(popover).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(popover.locator("[data-net='dl-item']")).toHaveCount(6);
  await expect(popover).toContainText("WAN fetch");
  await expect(popover).toContainText("Local cache");
  expect(await cardDocumentTop()).toBe(cardTopBefore);

  // Switch between Live and Window scopes inside the popover
  await popover.getByRole("button", { name: /Window/ }).click();
  await expect(popover.getByRole("button", { name: /Window/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(popover).toContainText("Peak");

  // Dismiss via Escape restores focus to trigger and preserves layout
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  expect(await cardDocumentTop()).toBe(cardTopBefore);

  // Dismiss via explicit Close button works too
  await trigger.click();
  await expect(popover).toBeVisible();
  await popover.getByRole("button", { name: "Close network downloads" }).click();
  await expect(popover).toBeHidden();

  // 4. Hovering a worker in the top runner summary reveals that worker's current Top 3 downloads
  const jwHead = page.locator("[data-worker-downloads='dell-jw22zc3']");
  await jwHead.hover();
  await page.clock.runFor(200);
  const workerHover = page.locator("[data-net='worker-hover-card']");
  await expect(workerHover).toBeVisible();
  await expect(workerHover).toContainText("dell-jw22zc3");
  await expect(workerHover.locator("[data-net='dl-item']")).toHaveCount(3);
  await expect(workerHover.locator("[data-net='dl-item']").nth(0)).toContainText("crates.io");
  await expect(workerHover.locator("[data-net='dl-item']").nth(0)).toContainText("18.4 MB/s");
  await expect(workerHover.locator("[data-net='dl-item']").nth(1)).toContainText(
    "github.com/forge-ci/soldr",
  );

  // Clicking a worker's download pill opens the pinned popover pre-filtered to that worker
  await page.locator("[data-worker-downloads-trigger='dell-fsx3mn2']").click();
  await expect(popover).toBeVisible();
  await expect(popover.getByRole("button", { name: "dell-fsx3mn2" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(popover.locator("[data-net='dl-item']")).toHaveCount(3);
  await expect(popover.locator("[data-net='dl-item']").nth(0)).toContainText("archive.ubuntu.com");
  await popover.getByRole("button", { name: "All hosts" }).click();
  await expect(popover.locator("[data-net='dl-item']")).toHaveCount(6);
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();

  // 5. Hovering a worker in the Network throughput legend filters the hover card to that worker
  await netCard.locator("[data-net='legend-host']", { hasText: "dell-fsx3mn2" }).hover();
  await page.clock.runFor(200);
  await expect(hoverCard).toBeVisible();
  await expect(hoverCard).toContainText("dell-fsx3mn2");
  await expect(hoverCard.locator("[data-net='dl-item']").nth(0)).toContainText(
    "archive.ubuntu.com",
  );
});

test("quiet-now falls back to window spikes and unavailable telemetry explains setup", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setupDashboard(page, "quiet-fallback");
  const netCard = page.locator("article[data-ui=chart-card][aria-label='Network throughput']");
  await netCard.getByRole("heading", { name: "Network throughput" }).hover();
  await page.clock.runFor(200);
  await expect(netCard.locator("[data-net='hover-card']")).toContainText("Quiet now · 15 min");
  await expect(netCard.locator("[data-net='hover-card']")).toContainText("github.com/releases");

  await setupDashboard(page, "unavailable");
  await netCard.getByRole("heading", { name: "Network throughput" }).hover();
  await page.clock.runFor(200);
  await expect(netCard.locator("[data-net='hover-card']")).toContainText(
    "Awaiting network fetch telemetry",
  );
});

for (const scheme of ["light", "dark"] as const) {
  test(`axe WCAG accessibility passes in ${scheme} mode for hover card and pinned popover`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 960 });
    await setupDashboard(page, "active");

    const netCard = page.locator("article[data-ui=chart-card][aria-label='Network throughput']");
    const trigger = netCard.getByRole("button", { name: /Top 3/ });
    await expect(trigger).toHaveAttribute("data-active", "");
    await netCard.getByRole("heading", { name: "Network throughput" }).hover();
    await page.clock.runFor(200);
    const hoverCard = netCard.locator("[data-net='hover-card']");
    await expect(hoverCard).toBeVisible();
    await expect(hoverCard.locator("[data-net='dl-item']")).toHaveCount(3);

    const hoverAxe = await new AxeBuilder({ page })
      .include("article[data-ui=chart-card][aria-label='Network throughput']")
      .analyze();
    expect(hoverAxe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

    await trigger.click();
    await expect(page.getByRole("dialog", { name: "Network downloads" })).toBeVisible();
    const popAxe = await new AxeBuilder({ page }).include("#net-downloads-popover").analyze();
    expect(popAxe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });
}

test("mobile 390px viewport opens pinned popover without horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupDashboard(page, "active");
  const netCard = page.locator("article[data-ui=chart-card][aria-label='Network throughput']");
  await netCard.getByRole("button", { name: /Top 3/ }).click();
  const popover = page.getByRole("dialog", { name: "Network downloads" });
  await expect(popover).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
});
