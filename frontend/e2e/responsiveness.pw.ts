import { expect, test } from "@playwright/test";

import { METRIC_FIELDS } from "../src/api";
import type { components } from "../src/generated/api-types";
import { assertZeroLeakedAnimationsAndClips, attachConsoleErrorGuard } from "./helpers/invariants";
import { measurePageWork } from "./helpers/page-work";

type JobsFeedMock = components["schemas"]["JobsFeed"];
type LiveJobMock = components["schemas"]["LiveJob"];

function makeDiagnostics(cpu: number): Record<string, unknown> {
  return {
    cpu_on_pct: cpu,
    cpu_iowait_pct: 1.5,
    cpu_steal_pct: 0,
    cpu_ci_jobs_pct: cpu * 0.6,
    cpu_attestation_pct: cpu * 0.25,
    cpu_system_other_pct: cpu * 0.15,
    cpu_max_core_pct: Math.min(100, cpu * 1.4),
    cpu_busy_cores: 8,
    cpu_temp_max_c: 68,
    jobs_ci_running: 8,
    jobs_attestation_running: 2,
    jobs_total_running: 10,
    devices: {},
  };
}

function makeSample(ts: number, cpu: number): Record<string, unknown> {
  const base = Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1]));
  return {
    ...base,
    ts,
    cpu_pct: cpu,
    cpu_count: 64,
    load1: 8.5,
    load5: 7.2,
    load15: 6.1,
    mem_total_bytes: 128 * 1024 ** 3,
    mem_used_bytes: 64 * 1024 ** 3,
    swap_total_bytes: 0,
    swap_used_bytes: 0,
    net_rx_bps: 12_000_000,
    net_tx_bps: 4_000_000,
    disk_read_bps: 2_000_000,
    disk_write_bps: 8_000_000,
    uptime_s: 86_400,
    diagnostics: makeDiagnostics(cpu),
  };
}

function makeRunningJob(id: number, now: number): LiveJobMock {
  return {
    id,
    run_id: 10_000 + id,
    attempt: 1,
    repo: id % 2 === 0 ? "forge-ci/soldr" : "talos-hq/clud",
    workflow: "CI",
    title: "CI",
    name: `Matrix build #${String(id)}`,
    branch: "main",
    status: "in_progress",
    conclusion: null,
    runner_name: `dell-fsx3mn2-dyn-forge-ci-${String((id % 24) + 1)}`,
    runner: null,
    placement: "Dell",
    html_url: null,
    head_sha: "abcdef123456",
    actor: "ci-bot",
    pr_number: 100 + id,
    labels: ["forge-pool"],
    created_at: now - 650,
    started_at: now - 600,
    ref: "pr",
    state: "running",
    host: "dell-fsx3mn2",
    slot: `forge-ci-${String((id % 24) + 1)}`,
    stale: false,
    completed_at: null,
    waited_s: 50,
    runtime_s: 600,
    typical_s: 900,
    p95_s: 1500,
    baseline_samples: 12,
    eta: null,
    steps: [
      ["Checkout", "completed", "success"],
      ["Build", "in_progress", null],
      ["Test", "queued", null],
    ],
  };
}

test("stays responsive under 2h history, 40 GitOps jobs, SSE bursts, and detects stale deploys", async ({
  browser,
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  const now = 1_800_000_000;

  const hostSpecs = [
    { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "homelab" },
    { id: "dell-fsx3mn2", label: "dell-fsx3mn2", role: "runner", location: "homelab" },
    { id: "admin-droplet", label: "Admin droplet", role: "admin", location: "cloud" },
  ];
  const statuses = hostSpecs.map((host) => ({
    host,
    online: true,
    last_seen: now - 2,
    latest: makeSample(now - 2, 38),
  }));

  await page.clock.install({ time: now * 1000 });
  await page.addInitScript((hosts) => {
    class MockEventSource extends EventTarget {
      static latest: MockEventSource | null = null;
      static sequence = 0;
      readonly url: string;
      constructor(url: string) {
        super();
        this.url = url;
        MockEventSource.latest = this;
        queueMicrotask(() => {
          this.dispatchEvent(new Event("open"));
          this.dispatchEvent(
            new MessageEvent("snapshot", {
              lastEventId: `test:${String(MockEventSource.sequence)}`,
              data: JSON.stringify({
                now: Date.now() / 1000,
                version: `test:${String(MockEventSource.sequence)}`,
                hosts,
                gitops_version:
                  MockEventSource.sequence === 0
                    ? null
                    : `test:${String(MockEventSource.sequence)}`,
              }),
            }),
          );
        });
      }
      close(): void {
        return undefined;
      }
    }
    Object.defineProperty(window, "EventSource", { value: MockEventSource });
    Object.defineProperty(window, "__emitSse", {
      value: (type: string, data: string): void => {
        if (type === "gitops") MockEventSource.sequence += 1;
        MockEventSource.latest?.dispatchEvent(
          new MessageEvent(type, {
            data,
            lastEventId: `test:${String(MockEventSource.sequence)}`,
          }),
        );
      },
    });
  }, statuses);

  // Build 2 hours of 10s samples across all hosts (2,160 samples total)
  const sampleCount = 720;
  const ts = Array.from({ length: sampleCount }, (_, i) => now - (sampleCount - i) * 10);
  const baseColumns = Object.fromEntries(METRIC_FIELDS.map((field) => [field, ts.map(() => 1)]));
  const historyHosts: Record<
    string,
    {
      ts: number[];
      columns: Record<string, number[]>;
      diagnostics: Record<string, unknown>[];
    }
  > = {};
  for (const h of hostSpecs) {
    const cpuValues = ts.map((_, i) => 20 + ((i * 7) % 60));
    historyHosts[h.id] = {
      ts,
      columns: {
        ...baseColumns,
        cpu_pct: cpuValues,
        cpu_count: ts.map(() => (h.id === "admin-droplet" ? 2 : 64)),
        load1: ts.map(() => 8),
        load5: ts.map(() => 7),
        load15: ts.map(() => 6),
        mem_total_bytes: ts.map(() => 128 * 1024 ** 3),
        mem_used_bytes: ts.map(() => 64 * 1024 ** 3),
        swap_total_bytes: ts.map(() => 0),
        swap_used_bytes: ts.map(() => 0),
        net_rx_bps: ts.map(() => 10_000_000),
        net_tx_bps: ts.map(() => 3_000_000),
        disk_read_bps: ts.map(() => 1_000_000),
        disk_write_bps: ts.map(() => 4_000_000),
        uptime_s: ts.map((_, i) => 86_400 + i * 10),
      },
      diagnostics: cpuValues.map((cpu) => makeDiagnostics(cpu)),
    };
  }

  let jobPollCount = 0;
  let jobsRevision = 0;
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/utilization/slots", (route) =>
    route.fulfill({ json: { hosts: [], fleet: [] } }),
  );
  await page.route("**/api/hosts", async (route) =>
    route.fulfill({
      headers: { "X-Forge-Build": "build-v1", "X-Forge-Stream-Version": "test:0" },
      json: statuses,
    }),
  );
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now, seconds: 7200, hosts: historyHosts } }),
  );
  await page.route("**/api/artifacts/status", async (route) =>
    route.fulfill({
      json: {
        configured: false,
        reachable: false,
        error: null,
        service_url: null,
        status: "unconfigured",
        alerts: [],
        fetched_at: now,
      },
    }),
  );
  await page.route("**/api/attestation-stats", async (route) =>
    route.fulfill({
      json: {
        version: 1,
        start_unix_ms: (now - 86400) * 1000,
        end_unix_ms: now * 1000,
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
  await page.route("**/api/git-ops/fleet**", async (route) =>
    route.fulfill({
      json: {
        always_drain_before_update: true,
        update_deadline_minutes: 90,
        max_request_deadline_minutes: 360,
        signal_policy_hash: "sha256:test",
        hosts: [],
      },
    }),
  );
  await page.route("**/api/git-ops", async (route) =>
    route.fulfill({ json: { now, actions: null, runner_events: [] } }),
  );
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    jobPollCount += 1;
    const allJobs = Array.from({ length: 40 }, (_, i) => makeRunningJob(i + 1, now));
    // The server-side update completes 30 jobs and introduces 10 new ones.
    const jobs =
      jobsRevision === 0
        ? allJobs
        : [
            ...allJobs.slice(30),
            ...Array.from({ length: 10 }, (_, i) => makeRunningJob(100 + i, now)),
          ];
    const completions =
      jobsRevision === 0
        ? []
        : allJobs.slice(0, 30).map((j) => ({ id: j.id, repo: j.repo, conclusion: "success" }));
    const feed: JobsFeedMock = {
      now,
      observed_at: now - 3,
      repositories: ["forge-ci/soldr", "talos-hq/clud"],
      limited_repositories: [],
      host_options: ["dell-fsx3mn2"],
      hosts: [
        {
          host: "dell-fsx3mn2",
          lane: "forge-ci",
          age_s: 5,
          busy: 20,
          starting: 0,
          max: 24,
          queued: 0,
          hold: null,
        },
        {
          host: "dell-fsx3mn2",
          lane: "talos-hq",
          age_s: 5,
          busy: 10,
          starting: 0,
          max: 12,
          queued: 0,
          hold: null,
        },
      ],
      summary: {
        running: jobs.length,
        dell: jobs.length,
        hosted: 0,
        other: 0,
        queued: 0,
        stale_running: 0,
        stale_queued: 0,
        oldest_wait_s: null,
        wait_p50_s: 30,
        wait_p95_s: 60,
        runtime_p50_s: 600,
        runtime_p95_s: 1200,
        over_typical: 0,
        failed: 0,
        finished: completions.length,
      },
      jobs,
      completions,
    };
    return route.fulfill({
      headers: { "X-Forge-Stream-Version": `test:${String(jobsRevision)}` },
      json: feed,
    });
  });

  await page.goto("/");
  await expect(page.getByText("Streaming", { exact: true })).toBeVisible();

  // Switch to the 2-hour window. The charts redraw in slices and yield in between, so no
  // single task may hold the main thread for long.
  const work = await measurePageWork(browser, page, async () => {
    await page.getByRole("button", { name: "2 hours", exact: true }).click();
    // Six timer turns, as the redraw yields through the same event loop.
    await page.evaluate(async () => {
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    });
  });
  expect(
    work.longestTaskMs,
    `No main-thread task may use 250 ms of CPU during 2h chart draws (the longest took ${work.longestTaskWallMs.toFixed(0)} ms on the wall clock)`,
  ).toBeLessThan(250);

  // Switch to GitOps, switch to By org to exercise multi-group expand, trigger SSE burst completing 30 jobs, assert 0 leaked animations/clips.
  await page.getByRole("tab", { name: "GitOps", exact: true }).click();
  await page.getByRole("button", { name: "By org", exact: true }).click();
  await expect(page.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  jobsRevision = 3;
  await page.evaluate(() => {
    const emit = Reflect.get(window, "__emitSse") as unknown;
    if (typeof emit === "function") {
      Reflect.apply(emit, window, ["gitops", '{"type":"gitops","observed_at":1800000001}']);
      Reflect.apply(emit, window, ["gitops", '{"type":"gitops","observed_at":1800000002}']);
      Reflect.apply(emit, window, ["gitops", '{"type":"gitops","observed_at":1800000003}']);
    }
  });
  await expect(page.locator("#panel-gitops-jobs")).toContainText("Matrix build #100");
  await assertZeroLeakedAnimationsAndClips(page, "GitOps 30-job burst completion");

  // While the tab is hidden, GitOps SSE notifications must not trigger background polling.
  const pollsBeforeHidden = jobPollCount;
  jobsRevision = 5;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    const emit = Reflect.get(window, "__emitSse") as unknown;
    if (typeof emit === "function") {
      Reflect.apply(emit, window, ["gitops", '{"type":"gitops","observed_at":1800000010}']);
      Reflect.apply(emit, window, ["gitops", '{"type":"gitops","observed_at":1800000011}']);
    }
  });
  await page.clock.runFor(350);
  expect(jobPollCount, "Hidden tab must not run GitOps background polls on SSE bursts").toBe(
    pollsBeforeHidden,
  );
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });

  // Emitting a new SSE build fingerprint surfaces the visible Update available · Reload button.
  await page.evaluate(() => {
    const emit = Reflect.get(window, "__emitSse") as unknown;
    if (typeof emit === "function") {
      Reflect.apply(emit, window, ["build", '{"id":"build-v1"}']);
      Reflect.apply(emit, window, ["build", '{"id":"build-v2"}']);
    }
  });
  await expect(page.getByRole("button", { name: "Update available · Reload" })).toBeVisible();

  guard.assertNoErrors();
});
