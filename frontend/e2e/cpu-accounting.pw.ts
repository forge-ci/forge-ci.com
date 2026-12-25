import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { METRIC_FIELDS } from "../src/api";
import { assertAxeClean } from "./helpers/invariants";
import { mockSampleStream, pushSample } from "./helpers/sample-stream";
import { expectViewScreenshots, visualOnly } from "./helpers/visual";
import { mockJsonOnlyHistory } from "./helpers/telemetry";

const NOW = 1_800_000_000;

interface MockHostConfig {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly location: string;
  readonly cpu: number;
  readonly ciPct: number;
  readonly attestPct: number;
  readonly otherPct: number;
  readonly maxCore: number;
  readonly busyCores: number;
  readonly tempC: number | null;
  readonly jobsCi: number;
  readonly jobsAttest: number;
}

const HOSTS: readonly MockHostConfig[] = [
  {
    id: "dell-fsx3mn2",
    label: "dell-fsx3mn2",
    role: "runner",
    location: "lab",
    cpu: 29.4,
    ciPct: 21.9,
    attestPct: 1.7,
    otherPct: 5.8,
    maxCore: 85.3,
    busyCores: 6,
    tempC: 83.0,
    jobsCi: 4,
    jobsAttest: 1,
  },
  {
    id: "dell-jw22zc3",
    label: "dell-jw22zc3",
    role: "runner",
    location: "lab",
    cpu: 20.3,
    ciPct: 18.0,
    attestPct: 0.0,
    otherPct: 2.3,
    maxCore: 100.0,
    busyCores: 5,
    tempC: 89.0,
    jobsCi: 4,
    jobsAttest: 0,
  },
  {
    id: "admin-droplet",
    label: "Admin droplet",
    role: "admin",
    location: "do",
    cpu: 11.6,
    ciPct: 0.0,
    attestPct: 0.0,
    otherPct: 11.6,
    maxCore: 14.1,
    busyCores: 0,
    tempC: null,
    jobsCi: 0,
    jobsAttest: 0,
  },
];

function buildDiagnostics(host: MockHostConfig): Record<string, unknown> {
  const storm = host.id === "dell-jw22zc3";
  return {
    cpu_on_pct: host.cpu,
    cpu_iowait_pct: storm ? 43 : host.id === "admin-droplet" ? 0.2 : 11.9,
    cpu_steal_pct: 0,
    cpu_ci_jobs_pct: host.ciPct,
    cpu_attestation_pct: host.attestPct,
    cpu_system_other_pct: host.otherPct,
    cpu_max_core_pct: host.maxCore,
    cpu_busy_cores: host.busyCores,
    ...(host.tempC === null ? {} : { cpu_temp_max_c: host.tempC }),
    jobs_ci_running: host.jobsCi,
    jobs_attestation_running: host.jobsAttest,
    jobs_total_running: host.jobsCi + host.jobsAttest,
    ...(storm
      ? {
          cpu_user_pct: 10,
          cpu_system_pct: 5,
          cpu_idle_pct: 42,
          cpu_throttled_pct: 8,
          procs_running: 6,
          procs_blocked: 48,
          disk_flush_iops: 412,
          disk_flush_await_ms: 2340,
          disk_max_queue_depth: 890,
          vm: {
            dirty_bytes: 2.4 * 2 ** 30,
            writeback_bytes: 0.2 * 2 ** 30,
            write_cache_bytes: 2.6 * 2 ** 30,
            dirty_limit_bytes: 32 * 2 ** 30,
            dirty_limit_pct: 7.5,
            dirty_background_limit_bytes: 16 * 2 ** 30,
            dirty_background_pct: 16.25,
            write_cache_util_pct: 8.13,
            dirty_limit_ram_pct: 25,
            write_cancel_pct: 62,
            dirty_mode: "ratio",
            dirty_ratio: 25,
            dirty_background_ratio: 12,
            dirty_expire_centisecs: 3000,
          },
          io_stalls: {
            source: "wchan",
            samples: 5,
            d_threads_avg: 48,
            d_threads_max: 50,
            categories: { fsync: 31.2, btrfs_meta_rsv: 12.8, wbt_throttle: 4 },
            top_offenders: [
              { comm: "soldr-daemon", category: "fsync", d_threads_avg: 31.2, o_sync_fds: 18 },
              { comm: "rustc", category: "btrfs_meta_rsv", d_threads_avg: 12.8 },
            ],
          },
        }
      : {}),
    ...(host.id === "dell-fsx3mn2"
      ? {
          stack_stalls: {
            source: "ebpf",
            categories: { fsync: 27, direct_io: 6, writeback: 8, journal: 4 },
            cgroups: [{ id: "42", name: "runner-job.scope", categories: { direct_io: 6 } }],
          },
        }
      : {}),
    devices: {},
  };
}

function buildSample(host: MockHostConfig, ts: number): Record<string, unknown> {
  const base = Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1]));
  return {
    ...base,
    ts,
    cpu_pct: host.cpu,
    cpu_count: host.id === "admin-droplet" ? 2 : 64,
    load1: host.id === "admin-droplet" ? 0.5 : 30.4,
    mem_total_bytes: 128 * 2 ** 30,
    mem_used_bytes: 50 * 2 ** 30,
    uptime_s: 36_000,
    ...(host.id === "admin-droplet"
      ? {
          admin_jobs: {
            observed_at: ts,
            quick_online: 16,
            quick_busy: host.jobsCi,
            units: [],
          },
        }
      : {
          gh_jobs_running: host.jobsCi,
          gh_jobs_updated_at: ts,
          gh_runner_slots: 24,
          gh_runner_slots_updated_at: ts,
        }),
    diagnostics: buildDiagnostics(host),
  };
}

async function setupDashboard(page: Page): Promise<void> {
  await page.clock.install({ time: NOW * 1000 });
  const hosts = HOSTS.map((host) => ({
    host: { id: host.id, label: host.label, role: host.role, location: host.location },
    online: true,
    last_seen: NOW,
    latest: buildSample(host, NOW),
  }));
  await mockSampleStream(page, hosts);
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await mockJsonOnlyHistory(page);
  await page.route("**/api/hosts", (route) =>
    route.fulfill({ json: hosts, headers: { "X-Forge-Stream-Version": "test:0" } }),
  );
  await page.route("**/api/history?**", async (route) => {
    const ts = Array.from({ length: 120 }, (_, i) => NOW - (119 - i) * 5);
    await route.fulfill({
      json: {
        now: NOW,
        hosts: Object.fromEntries(
          HOSTS.map((host) => [
            host.id,
            {
              ts,
              columns: {
                ...Object.fromEntries(METRIC_FIELDS.map((field) => [field, ts.map(() => 1)])),
                cpu_pct: ts.map(() => host.cpu),
                cpu_count: ts.map(() => (host.id === "admin-droplet" ? 2 : 64)),
                mem_total_bytes: ts.map(() => 128 * 2 ** 30),
                mem_used_bytes: ts.map(() => 50 * 2 ** 30),
              },
              diagnostics: ts.map(() => buildDiagnostics(host)),
            },
          ]),
        ),
      },
    });
  });

  await Promise.all([page.waitForResponse(/\/api\/history\?/), page.goto("/")]);
  await expect(
    page.locator('article[data-ui=chart-card][aria-label="Concurrent jobs per runner"] canvas'),
  ).toBeVisible();
}

test("Utilization renders importance-ordered charts with package temperature last and zero-overflow tooltips", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setupDashboard(page);

  const cards = page.locator("[data-ui=card] + [data-ui=charts] > [data-ui=chart-card]");
  await expect(cards).toHaveCount(13);
  const titles = await cards.evaluateAll((els) =>
    els.map((e) => e.querySelector("h2")?.textContent),
  );
  expect(titles).toEqual([
    "Concurrent jobs per runner",
    "CPU busy time",
    "CPU Utilization & Sync/Page-Bypass Stall Breakdown",
    "Memory in use",
    "Write-cache utilization",
    "Linux load per logical CPU",
    "CI jobs CPU",
    "Attestation CPU",
    "Disk throughput",
    "Disk flush rate",
    "Network throughput",
    "CPU package temperature",
    "CPU package power",
  ]);

  // Verify the CPU busy time hover tooltip renders workload + thermal breakdown with zero overflow.
  const cpuCard = page.locator('article[data-ui=chart-card][aria-label="CPU busy time"]');
  await cpuCard.locator(".u-over").hover();
  const cpuTooltip = cpuCard.locator("[data-tooltip]");
  await expect(cpuTooltip).toBeVisible();
  await expect(cpuTooltip).toContainText("CPU attribution & thermals");
  await expect(cpuTooltip).toContainText("Peak 100% (5≥50%) · 89.0 °C");
  await expect(cpuTooltip).toContainText("CI 22% · Attest 1.7% · Other 5.8% · I/O 12%");
  const cpuOverflow = await cpuTooltip.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(cpuOverflow).toBeLessThanOrEqual(0);

  // Verify Concurrent jobs per runner hover tooltip shows CI + attestation split cleanly.
  const jobsCard = page.locator(
    'article[data-ui=chart-card][aria-label="Concurrent jobs per runner"]',
  );
  await jobsCard.locator(".u-over").hover();
  const jobsTooltip = jobsCard.locator("[data-tooltip]");
  await expect(jobsTooltip).toBeVisible();
  await expect(jobsTooltip).toContainText("Active workload split");
  await expect(jobsTooltip).toContainText("4 CI + 1 attest");
  const jobsOverflow = await jobsTooltip.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(jobsOverflow).toBeLessThanOrEqual(0);

  // Verify Write-cache utilization chart plots utilization % and discloses state & policy on hover.
  const wcCard = page.locator('article[data-ui=chart-card][aria-label="Write-cache utilization"]');
  await expect(wcCard.locator("canvas")).toBeVisible();
  await wcCard.locator(".u-over").hover();
  const wcTooltip = wcCard.locator("[data-tooltip]");
  await expect(wcTooltip).toBeVisible();
  await expect(wcTooltip).toContainText("Write-cache state & policy");
  await expect(wcTooltip).toContainText("2.6 GiB / 32.0 GiB");
  await expect(wcTooltip).toContainText("cancel 62%");
  await expect(wcTooltip).toContainText("25% ratio");
  await expect(wcTooltip).toContainText("expire 30s");
  const wcOverflow = await wcTooltip.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(wcOverflow).toBeLessThanOrEqual(0);

  // Verify Disk flush rate chart plots flushes/s (f/s) and discloses flush latency on hover.
  const flushCard = page.locator('article[data-ui=chart-card][aria-label="Disk flush rate"]');
  await expect(flushCard.locator("canvas")).toBeVisible();
  await flushCard.locator(".u-over").hover();
  const flushTooltip = flushCard.locator("[data-tooltip]");
  await expect(flushTooltip).toBeVisible();
  await expect(flushTooltip).toContainText("412 f/s");
  await expect(flushTooltip).toContainText("Flush latency (f_await)");
  await expect(flushTooltip).toContainText("2340.00 ms");
  const flushOverflow = await flushTooltip.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(flushOverflow).toBeLessThanOrEqual(0);

  // Verify Hosts tab surfaces peak core %, package temperature, and Write cache tile.
  await page.getByRole("tab", { name: "Hosts" }).click();
  await expect(page.getByText("64 cores · peak 100% · 89.0 °C")).toBeVisible();
  await expect(page.getByText("64 cores · peak 85% · 83.0 °C")).toBeVisible();
  await expect(page.getByText("2.6 GiB / 32.0 GiB · 25% ratio (25% RAM)")).toBeVisible();

  // Standalone CPU timing tab is folded into clickable drill-down details on Utilization CPU graphs (#126).
  await expect(page.getByRole("tab", { name: "CPU timing" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Utilization" }).click();
  const drawer = page.locator("#cpu-timing-drawer");
  await expect(drawer).toBeHidden();
  await expect(
    page.locator('article[data-ui=chart-card][aria-label="System & other CPU"]'),
  ).toHaveCount(0);

  const cpuToggle = cpuCard.locator("button[data-ui=cpu-timing-toggle]");
  await expect(cpuToggle).toHaveAttribute("aria-expanded", "false");
  await cpuToggle.click();
  await expect(drawer).toBeVisible();
  await expect(cpuToggle).toHaveAttribute("aria-expanded", "true");
  await expect(cpuToggle).toContainText("Hide timing");
  expect(page.url()).toContain("#utilization?cpu=timing");
  await expect(
    drawer.locator('article[data-ui=chart-card][aria-label="Hottest CPU core"] canvas'),
  ).toBeVisible();
  await expect(
    drawer.locator('article[data-ui=chart-card][aria-label="System & other CPU"] canvas'),
  ).toBeVisible();

  await drawer.getByRole("button", { name: "Hide CPU timing" }).click();
  await expect(drawer).toBeHidden();
  await expect(cpuToggle).toHaveAttribute("aria-expanded", "false");
});

test("the default CPU and stall chart exposes the sync storm on desktop and mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setupDashboard(page);
  const card = page.getByRole("region", {
    name: "CPU Utilization & Sync/Page-Bypass Stall Breakdown",
  });
  await expect(card.locator("canvas")).toHaveCount(2);
  await expect(card.getByLabel("CPU and stall host")).toHaveValue("dell-jw22zc3");
  await expect(card.getByText("Elevated I/O stalls")).toBeVisible();
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText("I/O wait 43%");
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText("2340.00 ms");
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText("Write cache 8.1%");
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText("bg limit 17.2 GB");
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText("Write cancel 62%");
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText(
    "Attribution source · wchan",
  );
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText(
    "soldr-daemon (31.20, 18 O_SYNC/O_DSYNC fds)",
  );
  await card.getByLabel("Block device overlay").selectOption("disk_flush_iops");
  await expect(card.getByText("Physical flush rate", { exact: true })).toBeVisible();
  await card.getByLabel("Block device overlay").selectOption("disk_max_queue_depth");
  await expect(card.getByText("Max physical queue depth", { exact: true })).toBeVisible();
  await assertAxeClean(page, "[data-chart=cpu-stall]");
  await page.setViewportSize({ width: 390, height: 844 });
  await assertAxeClean(page, "[data-chart=cpu-stall]");
  await expect
    .poll(() => card.evaluate((element) => element.scrollWidth - element.clientWidth))
    .toBeLessThanOrEqual(0);
  await card.getByLabel("CPU and stall host").selectOption("dell-fsx3mn2");
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText(
    "Attribution source · ebpf",
  );
  await expect(card.locator("[data-ui=cpu-stall-details]")).toContainText(
    "runner-job.scope · O_DIRECT 6",
  );
  await card.getByLabel("CPU and stall host").selectOption("admin-droplet");
  await expect(card.getByText("Elevated I/O stalls")).toHaveCount(0);
});

test("Utilization page has no horizontal overflow on 390px mobile and updates via SSE", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupDashboard(page);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Push a live SSE update with higher temperature and job count and verify runner summary updates.
  const baseFsx = HOSTS[0];
  expect(baseFsx).toBeDefined();
  if (baseFsx === undefined) return;
  const updatedFsx: MockHostConfig = {
    ...baseFsx,
    tempC: 91.5,
    maxCore: 98.0,
    jobsCi: 7,
    jobsAttest: 2,
  };
  await page.clock.runFor(1000);
  await pushSample(page, { host: updatedFsx.id, sample: buildSample(updatedFsx, NOW + 1) });
  await page.clock.runFor(5000);
  await expect(page.getByText(/Peak core 98% · 91\.5 °C/)).toBeVisible();
  await expect(page.getByText("7 / 24")).toBeVisible();
});

test("the CPU and stall chart and the device chart match their baselines", async ({ page }) => {
  visualOnly();
  await page.setViewportSize({ width: 1280, height: 900 });
  await setupDashboard(page);
  // The plots are canvases; the baselines cover the headings, controls, legends and readout.
  await page.addStyleTag({ content: "canvas { visibility: hidden !important; }" });
  const card = page.getByRole("region", {
    name: "CPU Utilization & Sync/Page-Bypass Stall Breakdown",
  });
  await expect(card.getByText("Elevated I/O stalls")).toBeVisible();
  await expectViewScreenshots(page, card, "cpu-stall-card");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("tab", { name: "Block devices", exact: true }).click();
  const devices = page.locator("#panel-devices [data-ui=chart-card]");
  await expect(devices.getByLabel("Device metric")).toBeVisible();
  await expectViewScreenshots(page, devices, "device-chart");
});
