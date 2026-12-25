import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import type { components } from "../src/generated/api-types";
import { assertDesktopAndMobileInvariants, attachConsoleErrorGuard } from "./helpers/invariants";
import { mockJsonOnlyHistory } from "./helpers/telemetry";

type FleetPolicyMock = components["schemas"]["FleetPolicy"];
type GitOpsFeedMock = components["schemas"]["GitOpsFeed"];
type JobsFeedMock = components["schemas"]["JobsFeed"];
type LiveJobMock = components["schemas"]["LiveJob"];

const NOW = 1_800_000_000;

function makeJob(
  overrides: Partial<LiveJobMock> & Pick<LiveJobMock, "id" | "repo" | "name">,
): LiveJobMock {
  return {
    run_id: 100 + overrides.id,
    attempt: 1,
    workflow: "CI",
    title: "CI",
    branch: "main",
    status: "in_progress",
    conclusion: null,
    runner_name: "dell-fsx3mn2-dyn-forge-ci-1",
    runner: null,
    placement: "Dell",
    html_url: null,
    head_sha: "abcdef123456",
    actor: "niteris",
    pr_number: null,
    labels: ["forge-pool"],
    created_at: NOW - 610,
    started_at: NOW - 600,
    ref: "main",
    state: "running",
    host: "dell-fsx3mn2",
    slot: "forge-ci-1",
    stale: false,
    completed_at: null,
    waited_s: 10,
    runtime_s: 600,
    typical_s: 900,
    p95_s: 1500,
    baseline_samples: 14,
    eta: null,
    steps: [
      ["Checkout", "completed", "success"],
      ["cargo test", "in_progress", null],
    ],
    ...overrides,
  };
}

function buildJobsFeed(status: string, repoFilter: string): JobsFeedMock {
  const allJobs: LiveJobMock[] = [
    makeJob({
      id: 1,
      repo: "forge-ci/soldr",
      name: "Linux x64",
      host: "dell-fsx3mn2",
      slot: "forge-ci-1",
      runtime_s: 2640,
      typical_s: 1080,
      p95_s: 2100,
    }),
    makeJob({
      id: 2,
      repo: "talos-hq/clud",
      name: "Build wheel",
      host: "dell-fsx3mn2",
      runner_name: "dell-fsx3mn2-dyn-talos-hq-3",
      slot: "talos-hq-3",
      runtime_s: 900,
      typical_s: 1200,
      p95_s: 1800,
    }),
    makeJob({
      id: 3,
      repo: "obs-rust/zccache",
      name: "Bench",
      status: "queued",
      state: "queued",
      host: "Unassigned",
      runner_name: null,
      slot: null,
      placement: "Unassigned",
      started_at: null,
      waited_s: 480,
      runtime_s: null,
      steps: [],
    }),
    makeJob({
      id: 4,
      repo: "forge-ci/reld",
      name: "Stale deploy",
      status: "queued",
      state: "queued",
      host: "Unassigned",
      runner_name: null,
      slot: null,
      placement: "Unassigned",
      started_at: null,
      waited_s: 106 * 86_400 + 16 * 3600,
      runtime_s: null,
      steps: [],
    }),
    makeJob({
      id: 5,
      repo: "forge-ci/soldr",
      name: "Nightly fuzz",
      status: "completed",
      conclusion: "failure",
      state: "finished",
      completed_at: NOW - 300,
      runtime_s: 420,
      steps: [["Run fuzz", "completed", "failure"]],
    }),
  ];

  const byStatus = allJobs.filter((job) => {
    if (status === "running") return job.state === "running";
    if (status === "queued") return job.state === "queued";
    if (status === "over_typical") {
      return (
        job.state === "running" &&
        job.runtime_s !== null &&
        typeof job.p95_s === "number" &&
        job.runtime_s > job.p95_s
      );
    }
    if (status === "failed") return job.state === "finished" && job.conclusion === "failure";
    if (status === "finished") return job.state === "finished";
    return job.state === "running" || job.state === "queued";
  });
  const filtered = repoFilter === "" ? byStatus : byStatus.filter((job) => job.repo === repoFilter);

  return {
    now: NOW,
    observed_at: NOW - 46,
    repositories: ["forge-ci/soldr", "forge-ci/reld", "talos-hq/clud", "obs-rust/zccache"],
    limited_repositories: ["forge-ci/reld", "obs-rust/zccache"],
    host_options: ["dell-fsx3mn2", "dell-jw22zc3"],
    completions: [],
    hosts: [
      {
        host: "dell-fsx3mn2",
        lane: "forge-ci",
        age_s: 14,
        busy: 14,
        starting: 1,
        max: 24,
        queued: 1,
        hold: null,
      },
      {
        host: "dell-fsx3mn2",
        lane: "talos-hq",
        age_s: 14,
        busy: 5,
        starting: 0,
        max: 12,
        queued: 0,
        hold: null,
      },
    ],
    summary: {
      running: 2,
      dell: 2,
      hosted: 0,
      other: 0,
      queued: 2,
      stale_running: 0,
      stale_queued: 1,
      oldest_wait_s: 106 * 86_400 + 16 * 3600,
      wait_p50_s: 0,
      wait_p95_s: 360,
      runtime_p50_s: 60,
      runtime_p95_s: 1200,
      over_typical: 1,
      failed: 10,
      finished: 749,
    },
    jobs: filtered,
  };
}

async function mockDashboardApis(page: Page): Promise<{ readonly artifactRequests: () => number }> {
  let artifactCalls = 0;
  await page.addInitScript(() => {
    class NoopEventSource extends EventTarget {
      close(): void {
        return undefined;
      }
    }
    Object.defineProperty(window, "EventSource", { value: NoopEventSource });
  });
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await mockJsonOnlyHistory(page);
  await page.route("**/api/utilization/slots", (route) =>
    route.fulfill({ json: { hosts: [], fleet: [] } }),
  );
  await page.route("**/api/artifacts/status", async (route) => {
    artifactCalls += 1;
    return route.fulfill({
      json: {
        configured: true,
        reachable: true,
        error: null,
        service_url: "https://artifacts.forge-ci.com",
        status: "online",
        uptime_secs: 3600,
        active_entries: 9,
        active_stream_leases: 2,
        spool_disk_total_bytes: 10_000_000_000,
        spool_disk_used_bytes: 4_000_000_000,
        spool_disk_free_bytes: 6_000_000_000,
        spool_utilization_pct: 40,
        max_r2_bytes: 8 * 1024 ** 3,
        r2_bytes_used: 4 * 1024 ** 3,
        r2_ttl_secs: 86_400,
        counters: {
          uploads_started: 25,
          uploads_completed: 24,
          uploads_failed: 1,
          stream_leases_granted: 18,
          r2_redirects_granted: 6,
          bytes_uploaded_total: 6 * 1024 ** 3,
          bytes_streamed_total: 4 * 1024 ** 3,
          r2_commit_errors: 0,
        },
        alerts: [
          {
            code: "stalled_stream_lease",
            severity: "warning",
            message: "1 stream lease older than 120s",
          },
        ],
        fetched_at: NOW,
      },
    });
  });
  await page.route("**/api/attestation-stats", async (route) =>
    route.fulfill({
      json: {
        version: 1,
        start_unix_ms: (NOW - 86400) * 1000,
        end_unix_ms: NOW * 1000,
        completed: 0,
        succeeded: 0,
        failed: 0,
        worker_ms: { p50: null, p95: null },
        command_ms: { p50: null, p95: null },
        publication_ms: { p50: null, p95: null },
        lock_ms: { p50: null, p95: null },
        preparation_ms: { p50: null, p95: null },
        postprocessing_ms: { p50: null, p95: null },
        recent: [],
      },
    }),
  );
  await page.route("**/api/hosts", async (route) =>
    route.fulfill({
      json: [
        {
          host: { id: "admin-droplet", label: "Admin droplet", role: "admin", location: "do" },
          online: true,
          last_seen: NOW,
          latest: null,
          admin_jobs: { observed_at: NOW, quick_online: 16, quick_busy: 3, units: [] },
        },
      ],
    }),
  );
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now: NOW, hosts: {} } }),
  );
  const fleetMock: FleetPolicyMock = {
    always_drain_before_update: true,
    update_deadline_minutes: 90,
    max_request_deadline_minutes: 360,
    signal_policy_hash: "sha256:test",
    hosts: [
      {
        host: "dell-fsx3mn2",
        state: "serving",
        busy: 19,
        capacity: 24,
        queued: 1,
        lanes: [
          {
            host: "dell-fsx3mn2",
            lane: "forge-ci",
            age_s: 14,
            busy: 14,
            starting: 1,
            max: 24,
            queued: 1,
          },
          {
            host: "dell-fsx3mn2",
            lane: "talos-hq",
            age_s: 14,
            busy: 5,
            starting: 0,
            max: 12,
            queued: 0,
          },
        ],
        drain: null,
        deploy: null,
      },
    ],
  };
  await page.route("**/api/git-ops/fleet**", async (route) => route.fulfill({ json: fleetMock }));
  const auditMock: GitOpsFeedMock = {
    now: NOW,
    actions: { observed_at: NOW - 46, repositories: [] },
    runner_events: [],
  };
  await page.route("**/api/git-ops", async (route) => route.fulfill({ json: auditMock }));
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    const url = new URL(route.request().url());
    const status = url.searchParams.get("status") ?? "active";
    const repo = url.searchParams.get("repo") ?? "";
    return route.fulfill({ json: buildJobsFeed(status, repo) });
  });
  return { artifactRequests: () => artifactCalls };
}

test("persists #hash routes across reload and supports simulated + browser Back/Forward", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await mockDashboardApis(page);

  await page.goto("/#gitops?status=queued");
  await expect(page.getByRole("tab", { name: "GitOps", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator('button[data-kpi-id="queued"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Reloading preserves #gitops?status=queued instead of snapping back to Utilization.
  await page.reload();
  await expect(page.getByRole("tab", { name: "GitOps", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(page.url()).toContain("#gitops?status=queued");

  // Navigate across KPI cards, sub-tabs, and top-level tabs.
  const backBtn = page.locator('button[data-history-action="back"]');
  const fwdBtn = page.locator('button[data-history-action="forward"]');
  await expect(backBtn).toBeDisabled();

  await page.locator('button[data-kpi-id="slots_busy"]').click();
  await expect(page).toHaveURL(/#gitops\/fleet$/);
  await expect(page.locator("#panel-gitops-hosts")).toContainText("dell-fsx3mn2");
  await expect(backBtn).toBeEnabled();
  await expect(backBtn).toHaveAttribute("aria-label", /Back to GitOps/);

  await page.getByRole("tab", { name: "Hosts", exact: true }).click();
  await expect(page).toHaveURL(/#hosts$/);

  // Simulated Back button returns to #gitops/fleet, then #gitops?status=queued.
  await backBtn.click();
  await expect(page).toHaveURL(/#gitops\/fleet$/);
  await expect(page.getByRole("tab", { name: "GitOps", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(fwdBtn).toBeEnabled();

  await backBtn.click();
  await expect(page).toHaveURL(/#gitops\?status=queued$/);

  // Simulated Forward button steps back to #gitops/fleet.
  await fwdBtn.click();
  await expect(page).toHaveURL(/#gitops\/fleet$/);

  // Browser native Back/Forward stays synchronized too.
  await page.goBack();
  await expect(page).toHaveURL(/#gitops\?status=queued$/);
  await page.goForward();
  await expect(page).toHaveURL(/#gitops\/fleet$/);

  // Reload on #gitops/fleet preserves sub-tab.
  await page.reload();
  await expect(page).toHaveURL(/#gitops\/fleet$/);
  await expect(page.locator("#panel-gitops-hosts")).toContainText("dell-fsx3mn2");

  // Legacy #cpu hash redirects cleanly to Utilization with the CPU timing drawer open (#126).
  await page.goto("/#cpu");
  await expect(page).toHaveURL(/#utilization\?cpu=timing$/);
  await expect(page.locator("#cpu-timing-drawer")).toBeVisible();

  guard.assertNoErrors();
});

test("renders blind-audit UX fixes, all 7 KPI card actions, runner->org hierarchy, Artifact Cache split (#125), and CPU timing drill-down (#126)", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await mockDashboardApis(page);

  await page.goto("/#utilization");
  const utilTitles = await page
    .locator("#panel-utilization > [data-ui=charts] [data-ui=chart-head] h2")
    .allTextContents();
  expect(utilTitles).toEqual([
    "Concurrent jobs per runner",
    "CPU busy time",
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
  expect(utilTitles).not.toContain("Hottest CPU core");

  // #126: No standalone CPU timing tab; clicking a CPU graph toggle lazily opens CPU timing breakdown.
  await expect(page.getByRole("tab", { name: "CPU timing" })).toHaveCount(0);
  const cpuDrawer = page.locator("#cpu-timing-drawer");
  await expect(cpuDrawer).toBeHidden();
  await page
    .locator('article[data-ui=chart-card][aria-label="CPU busy time"]')
    .getByRole("button", { name: /Timing details/i })
    .click();
  await expect(cpuDrawer).toBeVisible();
  expect(page.url()).toContain("#utilization?cpu=timing");
  const cpuTitles = await cpuDrawer.locator("[data-ui=chart-head] h2").allTextContents();
  expect(cpuTitles).toContain("Hottest CPU core");
  expect(cpuTitles).toContain("System & other CPU");

  // #125: Utilization shows abbreviated Artifact Cache strip with jump link into GitOps.
  const artifactSummary = page.locator("#panel-utilization #artifact-cache-summary");
  await expect(artifactSummary).toBeVisible();
  await expect(artifactSummary).toContainText("R2 50%");
  await expect(artifactSummary).toContainText("Spool 40%");
  await expect(artifactSummary).toContainText("75% stream");
  await expect(artifactSummary).toContainText("1 alert");
  await expect(page.locator("#panel-utilization #gitops-artifact-cache")).toHaveCount(0);

  await assertDesktopAndMobileInvariants(page, "#panel-utilization", "Utilization #125/#126");
  await page.setViewportSize({ width: 1280, height: 800 });

  // Clicking "Full stats in GitOps" jumps directly to GitOps where the full Artifact Cache card lives.
  await artifactSummary.getByRole("button", { name: /Full stats in GitOps/i }).click();
  await expect(page).toHaveURL(/#gitops$/);
  const fullArtifacts = page.locator("#panel-gitops-jobs #gitops-artifact-cache");
  await expect(fullArtifacts).toBeVisible();
  await expect(fullArtifacts).toContainText("Cut-through hit ratio");
  await expect(fullArtifacts).toContainText("Render spool (10 GB)");
  await expect(fullArtifacts).toContainText("Cloudflare R2 budget (8 GiB cap)");

  await expect(page.locator('[data-ops="sync-pill"]')).toContainText("GitHub sync 46s ago");

  // Expandable amber stale-repo callout banner with repo filter chips.
  const staleBanner = page.locator('[data-ops="stale-banner"]');
  await expect(staleBanner).toBeVisible();
  await expect(staleBanner).toContainText("2 of 4 repositories have stale or incomplete data");
  const staleDetails = staleBanner.locator("details");
  await staleDetails.locator("summary").click();
  await expect(staleDetails).toHaveAttribute("open", "");
  await expect(staleBanner.getByRole("button", { name: "forge-ci/reld" })).toBeVisible();

  // Failed card shows failure rate % without "sampled completions" wording.
  const failedCard = page.locator('button[data-kpi-id="failed"]');
  await expect(failedCard).toContainText("1.3% of 749 · 1h");
  await expect(failedCard).not.toContainText("sampled");

  // Slots busy card renders two classes: Row 1 Quick/admin (busy/N) and Row 2 Workers (busy/N).
  const slotsCard = page.locator('button[data-kpi-id="slots_busy"]');
  await expect(slotsCard).toContainText("Quick/admin");
  await expect(slotsCard).toContainText("3/16");
  await expect(slotsCard).toContainText("Workers");
  await expect(slotsCard).toContainText("19/24");

  // Runner host -> org sub-header -> 2-space indented job rows (#124).
  const firstSubhead = page.locator("tbody tr[data-host-org]").first();
  const firstIndented = page.locator("tbody tr[data-parent-repo]").first();
  await expect(firstSubhead).toContainText("forge-ci");
  await expect(firstIndented).toContainText("soldr");
  const indentCheck = await page.evaluate(() => {
    const sub = document.querySelector("tbody tr[data-host-org] td");
    const row = document.querySelector("tbody tr[data-parent-repo] td");
    if (sub === null || row === null) return { subPad: 0, rowPad: 0 };
    return {
      subPad: Number.parseFloat(getComputedStyle(sub).paddingLeft),
      rowPad: Number.parseFloat(getComputedStyle(row).paddingLeft),
    };
  });
  expect(indentCheck.rowPad).toBeGreaterThan(indentCheck.subPad);

  // Clicking all KPI cards applies expected filters/sub-tabs cleanly.
  await page.locator('button[data-kpi-id="running"]').click();
  await expect(page.locator('button[data-kpi-id="running"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.locator('button[data-kpi-id="queue_wait"]').click();
  await expect(page.locator('button[data-kpi-id="queued"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // Runtime markers legend must be hidden in Queued view.
  await expect(page.locator('[data-ops="runtime-legend"]')).toBeHidden();

  // Switch to By org while on Queued and verify deduplicated wait pills (no duplicate "wait 8m").
  await page.getByRole("button", { name: "By org", exact: true }).click();
  const obsSummary = page.locator('[data-ops="org-summary"]', { hasText: "obs-rust" });
  const obsText = (await obsSummary.textContent()) ?? "";
  expect(obsText).toContain("oldest wait 8m");
  expect(obsText.match(/8m/g)?.length).toBe(1);

  const forgeSummary = page.locator('[data-ops="org-summary"]', { hasText: "forge-ci" });
  const forgeText = (await forgeSummary.textContent()) ?? "";
  expect(forgeText).toContain("stale wait 106d 16h");
  expect(forgeText.match(/106d 16h/g)?.length).toBe(1);

  await page.locator('button[data-kpi-id="over_typical"]').click();
  await expect(page.locator('button[data-kpi-id="over_typical"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.locator('button[data-kpi-id="runtime"]').click();
  await expect(page.locator('button[data-kpi-id="runtime"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.locator('button[data-kpi-id="failed"]').click();
  await expect(page.locator('button[data-kpi-id="failed"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await page.getByRole("button", { name: "By host", exact: true }).click();

  await assertDesktopAndMobileInvariants(page, "#panel-git-ops", "GitOps #123/#124");
  guard.assertNoErrors();
});

test("the Artifact Cache summary and its full card share one status request", async ({ page }) => {
  const { artifactRequests } = await mockDashboardApis(page);
  // Stop the page clock: the 15 s refresh runs only when this test moves the clock, so the
  // request count does not depend on how fast the machine is.
  await page.clock.install({ time: (NOW - 60) * 1000 });
  await page.clock.pauseAt(NOW * 1000);

  await page.goto("/#utilization");
  const summary = page.locator("#panel-utilization #artifact-cache-summary");
  await expect(summary).toContainText("R2 50%");
  await summary.getByRole("button", { name: /Full stats in GitOps/i }).click();
  await expect(page.locator("#panel-gitops-jobs #gitops-artifact-cache")).toContainText(
    "Cut-through hit ratio",
  );
  expect(artifactRequests()).toBe(1);

  // One refresh interval later both views are served by one more request.
  await page.clock.fastForward(15_000);
  await expect.poll(artifactRequests).toBe(2);
});
