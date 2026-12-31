// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type ActiveEntry,
  buildLatencyBaselines,
  type CompletedAttestation,
  evaluateHost,
  evaluateSystemHealth,
  mergeRecentCompleted,
  OUTCOME_KIND,
  resolveLatencyBaseline,
} from "./attestation-model";
import { type HostAttestationView, mountAttestationStats, type Stats } from "./attestation-stats";
import {
  formatClock,
  formatClockRange,
  formatDate,
  formatDateTimeTooltip,
  formatTimeZoneLabel,
  toWireIsoUtc,
} from "./time";

function mockStatsResponse(stats: Stats): Response {
  return new Response(JSON.stringify(stats), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("Attestations pipeline panel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("shows >16 simultaneous active requests, build attributes, verdict diagnostics, chart, and stdout/stderr inspector", async () => {
    const emptyStats: Stats = {
      completed: 0,
      succeeded: 0,
      failed: 0,
      worker_ms: { p50: null, p95: null },
      command_ms: { p50: null, p95: null },
      publication_ms: { p50: null, p95: null },
    };
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.resolve(mockStatsResponse(emptyStats)));

    const panel = document.createElement("div");
    const handle = mountAttestationStats(panel);
    await flush();

    const now = 1_796_100_000;
    const manyRequests = Array.from({ length: 18 }, (_, index) => ({
      command: `soldr cargo clippy -p crate-${String(index)}`,
      crate: `crate-${String(index)}`,
      repo: "forge-ci/soldr",
      branch: "main",
      commit: "abcdef0123456789abcdef0123456789abcdef01",
      slot: index % 4,
      elapsedS: 10 + index,
      cpuPct: 4.5,
      session: index.toString(16).padStart(32, "a"),
      kind: "paired" as const,
      action: "cargo-clippy",
      target: "x86_64-unknown-linux-gnu",
      stage: index === 0 ? "prepare" : "command",
      stageElapsedS: 3,
      startedAt: now - 10 - index,
      timings: { lockMs: 2, preparationMs: 18 },
      outputLinesTotal: 2,
      outputTruncated: false,
      outputTail: [
        { stream: "stdout" as const, text: `Checking crate-${String(index)}`, tMs: 120 },
        { stream: "stderr" as const, text: "warning: unused variable", tMs: 240 },
      ],
    }));

    const hosts: HostAttestationView[] = [
      {
        id: "dell-fsx3mn2",
        label: "dell-fsx3mn2",
        online: true,
        lastSeen: now,
        attestation: {
          running: 18,
          cpuPct: 72.5,
          observedAt: now - 2,
          requests: manyRequests,
          pipeline: {
            workerVersion: "0.9.64",
            statsConfigured: true,
            statsOrigin: "https://signal.forge-ci.com",
            outboxPending: 1,
          },
        },
      },
      {
        id: "dell-jw22zc3",
        label: "dell-jw22zc3",
        online: false,
        lastSeen: now - 90,
        attestation: undefined,
      },
    ];

    handle.updateLive(hosts, now);
    expect(panel.querySelectorAll("[data-attest-row^='active:']")).toHaveLength(18);
    expect(panel.textContent).toContain("forge-ci/soldr");
    expect(panel.textContent).toContain("abcdef0");
    expect(panel.textContent).toContain("dell-jw22zc3 unreachable");
    expect(panel.textContent).toContain("1 queued");
    expect(panel.textContent).toContain("No completed attestations in this 24-hour period.");

    // Open inline inspector on the first active row and confirm it persists across live updates
    const firstInspect = panel.querySelector<HTMLButtonElement>("[data-attest='inspect']");
    expect(firstInspect).not.toBeNull();
    firstInspect?.click();
    expect(panel.querySelector("[data-attest='inspector']")).not.toBeNull();
    expect(panel.querySelector("[data-attest='output']")).not.toBeNull();
    expect(panel.textContent).toContain("warning: unused variable");

    handle.updateLive(hosts, now + 5);
    expect(panel.querySelector("[data-attest='output']")).not.toBeNull();

    // Finish all requests and verify /api/attestation-stats refreshes + chart & completed table populate
    const populatedStats: Stats = {
      completed: 2,
      succeeded: 1,
      failed: 1,
      worker_ms: { p50: 1400, p95: 4200 },
      command_ms: { p50: 1200, p95: 3800 },
      publication_ms: { p50: 15, p95: 40 },
      lock_ms: { p50: 2, p95: 12 },
      preparation_ms: { p50: 18, p95: 90 },
      postprocessing_ms: { p50: 5, p95: 25 },
      recent: [
        {
          worker: "dell-fsx3mn2",
          session: "0".padStart(32, "a"),
          action: "cargo-clippy",
          target: "x86_64-unknown-linux-gnu",
          repo: "forge-ci/soldr",
          branch: "feat/attestation-ui",
          commit: "1234567890abcdef1234567890abcdef12345678",
          exit_code: 0,
          started_unix_ms: (now - 10) * 1000,
          finished_unix_ms: (now - 8) * 1000,
          worker_ms: 1400,
          command_ms: 1200,
          publication_ms: 15,
          lock_ms: 2,
          preparation_ms: 18,
          postprocessing_ms: 5,
        },
        {
          worker: "dell-fsx3mn2",
          session: "1".padStart(32, "b"),
          action: "build",
          target: "x86_64-unknown-linux-gnu",
          repo: "forge-ci/bosn",
          branch: "main",
          commit: "fedcba9876543210fedcba9876543210fedcba98",
          exit_code: 101,
          started_unix_ms: (now - 40) * 1000,
          finished_unix_ms: (now - 35) * 1000,
          worker_ms: 4200,
          command_ms: 3800,
          publication_ms: 40,
          lock_ms: 12,
          preparation_ms: 90,
          postprocessing_ms: 25,
        },
      ],
    };
    fetchMock.mockImplementation(() => Promise.resolve(mockStatsResponse(populatedStats)));

    handle.updateLive(
      [
        {
          id: "dell-fsx3mn2",
          label: "dell-fsx3mn2",
          online: true,
          lastSeen: now + 10,
          attestation: {
            running: 0,
            cpuPct: 0,
            observedAt: now + 9,
            requests: [],
            pipeline: {
              workerVersion: "0.9.64",
              statsConfigured: true,
              outboxPending: 0,
            },
            recent: [
              {
                session: "0".padStart(32, "a"),
                kind: "paired",
                action: "cargo-clippy",
                crate: "crate-0",
                target: "x86_64-unknown-linux-gnu",
                repo: "forge-ci/soldr",
                branch: "feat/attestation-ui",
                commit: "1234567890abcdef1234567890abcdef12345678",
                slot: 1,
                exitCode: 0,
                startedAt: now - 10,
                finishedAt: now - 8,
                outputLinesTotal: 2,
                outputTruncated: false,
                outputTail: [{ stream: "stdout", text: "Finished dev [unoptimized]", tMs: 1200 }],
              },
            ],
          },
        },
        {
          id: "dell-jw22zc3",
          label: "dell-jw22zc3",
          online: true,
          lastSeen: now + 10,
          attestation: {
            running: 0,
            cpuPct: 0,
            observedAt: now - 60, // stale > 30s
            requests: [],
          },
        },
      ],
      now + 10,
    );
    await flush();

    expect(panel.querySelectorAll("[data-attest-row^='active:']")).toHaveLength(0);
    expect(panel.querySelectorAll("[data-attest-row^='recent:']")).toHaveLength(2);
    expect(panel.querySelector("[data-attest='latency-chart']")).not.toBeNull();
    expect(panel.textContent).toContain("dell-jw22zc3 telemetry stale");
    expect(panel.textContent).toContain("Attention");
    expect(panel.textContent).not.toContain("Intervention needed");
    expect(panel.textContent).toContain("forge-ci/bosn");
    expect(panel.textContent).toContain("Exit 101");

    // Inspect the completed row to reveal its stdout/stderr snapshot
    const completedInspect = panel.querySelector<HTMLButtonElement>(
      "[data-attest-row^='recent:'] [data-attest='inspect']",
    );
    completedInspect?.click();
    expect(panel.textContent).toContain("Finished dev [unoptimized]");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

function makeHealthyHosts(now: number): ReturnType<typeof evaluateHost>[] {
  const view: HostAttestationView = {
    id: "dell-fsx3mn2",
    label: "dell-fsx3mn2",
    online: true,
    lastSeen: now,
    attestation: {
      running: 0,
      cpuPct: 0,
      observedAt: now - 1,
      requests: [],
      pipeline: {
        workerVersion: "0.9.65",
        statsConfigured: true,
        outboxPending: 0,
      },
    },
  };
  return [evaluateHost(view, now)];
}

function makeRecentRow(
  index: number,
  overrides: Partial<CompletedAttestation> & { readonly nowMs: number },
): CompletedAttestation {
  const workerMs = overrides.worker_ms ?? 100_000;
  return {
    worker: "dell-fsx3mn2",
    session: index.toString(16).padStart(32, "a"),
    action: "lint",
    target: "x86_64-unknown-linux-gnu",
    repo: "zackees/soldr",
    branch: "main",
    commit: "abcdef0123456789abcdef0123456789abcdef01",
    exit_code: 0,
    started_unix_ms: overrides.nowMs - (index + 1) * 60_000,
    finished_unix_ms: overrides.nowMs - (index + 1) * 60_000 + workerMs,
    worker_ms: workerMs,
    command_ms: Math.round(workerMs * 0.9),
    publication_ms: 25,
    lock_ms: 5,
    preparation_ms: 500,
    postprocessing_ms: 50,
    ...overrides,
  };
}

describe("evaluateSystemHealth outcome classification and per-(repo, action) baselines", () => {
  const now = 1_796_200_000;
  const nowMs = now * 1000;

  it("never escalates command_failed runs alone to degraded", () => {
    const recent = Array.from({ length: 6 }, (_, i) =>
      makeRecentRow(i, {
        nowMs,
        exit_code: 101,
        outcome_kind: OUTCOME_KIND.COMMAND_FAILED,
        worker_ms: 120_000,
      }),
    );
    const stats: Stats = {
      completed: 6,
      succeeded: 0,
      failed: 6,
      worker_faults: 0,
      command_failures: 6,
      worker_ms: { p50: 120_000, p95: 130_000 },
      command_ms: { p50: 110_000, p95: 120_000 },
      publication_ms: { p50: 20, p95: 30 },
      recent,
    };
    const hosts = makeHealthyHosts(now);
    const completed = mergeRecentCompleted(stats, hosts);
    const verdict = evaluateSystemHealth("ok", stats, hosts, [], completed);

    expect(verdict.level).toBe("nominal");
    expect(verdict.level).not.toBe("degraded");
    expect(verdict.workerFaults).toBe(0);
    expect(verdict.commandFailures).toBe(6);
    expect(verdict.passRatePct).toBe(0);
    expect(
      verdict.findings.some(
        (f) => f.severity === "info" && f.text.includes("Command pass rate: 0%"),
      ),
    ).toBe(true);
  });

  it("triggers degraded on worker_faults meeting rate threshold or streak", () => {
    const hosts = makeHealthyHosts(now);

    // Rate threshold: 1/5 = 20% worker faults with sample floor met
    const rateStats: Stats = {
      completed: 5,
      succeeded: 4,
      failed: 1,
      worker_faults: 1,
      command_failures: 0,
      worker_ms: { p50: 100_000, p95: 110_000 },
      command_ms: { p50: 90_000, p95: 100_000 },
      publication_ms: { p50: 20, p95: 25 },
      recent: [
        makeRecentRow(0, { nowMs, exit_code: 1, outcome_kind: OUTCOME_KIND.WORKER_FAULT }),
        ...Array.from({ length: 4 }, (_, i) =>
          makeRecentRow(i + 1, { nowMs, exit_code: 0, outcome_kind: OUTCOME_KIND.OK }),
        ),
      ],
    };
    const rateVerdict = evaluateSystemHealth(
      "ok",
      rateStats,
      hosts,
      [],
      mergeRecentCompleted(rateStats, hosts),
    );
    expect(rateVerdict.level).toBe("degraded");
    expect(rateVerdict.title).toContain("Intervention needed");
    expect(rateVerdict.workerFaults).toBe(1);

    // Streak threshold: 2 consecutive worker faults even with < 5 samples
    const streakStats: Stats = {
      completed: 2,
      succeeded: 0,
      failed: 2,
      worker_faults: 2,
      command_failures: 0,
      worker_ms: { p50: 100_000, p95: 105_000 },
      command_ms: { p50: 90_000, p95: 95_000 },
      publication_ms: { p50: 20, p95: 25 },
      recent: [
        makeRecentRow(0, { nowMs, exit_code: 1, outcome_kind: OUTCOME_KIND.WORKER_FAULT }),
        makeRecentRow(1, { nowMs, exit_code: 1, outcome_kind: OUTCOME_KIND.WORKER_FAULT }),
      ],
    };
    const streakVerdict = evaluateSystemHealth(
      "ok",
      streakStats,
      hosts,
      [],
      mergeRecentCompleted(streakStats, hosts),
    );
    expect(streakVerdict.level).toBe("degraded");

    // Single transient worker fault in a larger healthy window warns instead of degrading
    const transientStats: Stats = {
      completed: 20,
      succeeded: 19,
      failed: 1,
      worker_faults: 1,
      command_failures: 0,
      worker_ms: { p50: 100_000, p95: 110_000 },
      command_ms: { p50: 90_000, p95: 100_000 },
      publication_ms: { p50: 20, p95: 25 },
      recent: [
        makeRecentRow(0, { nowMs, exit_code: 0, outcome_kind: OUTCOME_KIND.OK }),
        makeRecentRow(1, { nowMs, exit_code: 1, outcome_kind: OUTCOME_KIND.WORKER_FAULT }),
      ],
    };
    const transientVerdict = evaluateSystemHealth(
      "ok",
      transientStats,
      hosts,
      [],
      mergeRecentCompleted(transientStats, hosts),
    );
    expect(transientVerdict.level).toBe("warn");
  });

  it("does not produce false >2x p50 or tail-widening alerts for heterogeneous repos", () => {
    const hosts = makeHealthyHosts(now);
    const soldrRuns = [590_000, 600_000, 610_000, 605_000].map((ms, i) =>
      makeRecentRow(i, {
        nowMs,
        repo: "zackees/soldr",
        action: "lint",
        worker_ms: ms,
        outcome_kind: OUTCOME_KIND.OK,
      }),
    );
    const kernalRuns = [95_000, 100_000, 108_000, 102_000].map((ms, i) =>
      makeRecentRow(i + 10, {
        nowMs,
        repo: "zackees/kernal-api",
        action: "lint",
        worker_ms: ms,
        outcome_kind: OUTCOME_KIND.OK,
      }),
    );
    const stats: Stats = {
      completed: 8,
      succeeded: 8,
      failed: 0,
      worker_faults: 0,
      command_failures: 0,
      // Global stats mix 100s kernal-api and 600s soldr -> 6x global p95/p50
      worker_ms: { p50: 102_000, p95: 610_000 },
      command_ms: { p50: 95_000, p95: 580_000 },
      publication_ms: { p50: 20, p95: 35 },
      recent: [...soldrRuns, ...kernalRuns],
    };
    const completed = mergeRecentCompleted(stats, hosts);
    const verdict = evaluateSystemHealth("ok", stats, hosts, [], completed);

    expect(verdict.baselines.isHomogeneous).toBe(false);
    expect(verdict.slowCompleted).toBe(0);
    expect(verdict.slowCount).toBe(0);
    expect(verdict.tailRatio).not.toBeNull();
    expect(verdict.tailRatio ?? 99).toBeLessThan(1.2);
    expect(verdict.level).toBe("nominal");

    // Even when zackees/soldr has < 3 samples, it must not inherit zackees/kernal-api's 100s baseline
    const singleSoldrRun = soldrRuns.slice(0, 1);
    const sparseSoldrStats: Stats = {
      ...stats,
      completed: 5,
      succeeded: 5,
      recent: [...singleSoldrRun, ...kernalRuns],
    };
    const sparseCompleted = mergeRecentCompleted(sparseSoldrStats, hosts);
    const sparseVerdict = evaluateSystemHealth("ok", sparseSoldrStats, hosts, [], sparseCompleted);
    expect(sparseVerdict.slowCount).toBe(0);
    expect(sparseVerdict.level).toBe("nominal");
  });

  it("still detects genuine >2x outliers within the same (repo, action) class and per-action fallback", () => {
    const hosts = makeHealthyHosts(now);
    const soldrRuns = [600_000, 600_000, 605_000, 1_500_000].map((ms, i) =>
      makeRecentRow(i, {
        nowMs,
        repo: "zackees/soldr",
        action: "lint",
        worker_ms: ms,
        outcome_kind: OUTCOME_KIND.OK,
      }),
    );
    const kernalRuns = [100_000, 100_000, 102_000, 105_000].map((ms, i) =>
      makeRecentRow(i + 10, {
        nowMs,
        repo: "zackees/kernal-api",
        action: "lint",
        worker_ms: ms,
        outcome_kind: OUTCOME_KIND.OK,
      }),
    );
    const stats: Stats = {
      completed: 8,
      succeeded: 8,
      failed: 0,
      worker_faults: 0,
      command_failures: 0,
      worker_ms: { p50: 350_000, p95: 1_500_000 },
      command_ms: { p50: 320_000, p95: 1_400_000 },
      publication_ms: { p50: 20, p95: 35 },
      recent: [...soldrRuns, ...kernalRuns],
    };
    const completed = mergeRecentCompleted(stats, hosts);
    const slowActiveEntry: ActiveEntry = {
      key: "dell-fsx3mn2:active-kernal",
      hostId: "dell-fsx3mn2",
      hostLabel: "dell-fsx3mn2",
      startedAtMs: nowMs - 250_000,
      elapsedMs: 250_000, // > 2x kernal-api 101s median
      request: {
        command: "soldr lint",
        crate: "kernal-api",
        repo: "zackees/kernal-api",
        action: "lint",
        elapsedS: 250,
        cpuPct: 40,
      },
    };
    const verdict = evaluateSystemHealth("ok", stats, hosts, [slowActiveEntry], completed);

    expect(verdict.slowCompleted).toBe(1);
    expect(verdict.slowActive).toBe(1);
    expect(verdict.slowCount).toBe(2);
    expect(verdict.level).toBe("warn");

    // Verify per-action fallback when repo is absent
    const noRepoRows = [10_000, 10_000, 10_000, 30_000].map((ms, i) =>
      makeRecentRow(i + 20, { nowMs, repo: null, action: "cargo-clippy", worker_ms: ms }),
    );
    const noRepoStats: Stats = {
      completed: 4,
      succeeded: 4,
      failed: 0,
      worker_ms: { p50: 10_000, p95: 30_000 },
      command_ms: { p50: 9_000, p95: 28_000 },
      publication_ms: { p50: 20, p95: 20 },
      recent: noRepoRows,
    };
    const noRepoCompleted = mergeRecentCompleted(noRepoStats, hosts);
    const baselines = buildLatencyBaselines(noRepoStats, noRepoCompleted);
    const actionBaseline = resolveLatencyBaseline(baselines, {
      repo: null,
      action: "cargo-clippy",
    });
    expect(actionBaseline?.scope).toBe("action");
    expect(actionBaseline?.p50Ms).toBe(10_000);
  });

  it("handles legacy payloads without outcome_kind or worker_faults cleanly", () => {
    const hosts = makeHealthyHosts(now);

    // Below ATTESTATION.minFailureRateSamples (5): 1/2 failures warns rather than falsely degrading
    const smallLegacy: Stats = {
      completed: 2,
      succeeded: 1,
      failed: 1,
      worker_ms: { p50: 50_000, p95: 60_000 },
      command_ms: { p50: 45_000, p95: 55_000 },
      publication_ms: { p50: 20, p95: 20 },
      recent: [
        makeRecentRow(0, { nowMs, exit_code: 0, worker_ms: 50_000 }),
        makeRecentRow(1, { nowMs, exit_code: 101, worker_ms: 60_000 }),
      ],
    };
    const smallVerdict = evaluateSystemHealth(
      "ok",
      smallLegacy,
      hosts,
      [],
      mergeRecentCompleted(smallLegacy, hosts),
    );
    expect(smallVerdict.outcomes.hasClassifiedOutcomes).toBe(false);
    expect(smallVerdict.level).toBe("warn");

    // At or above sample floor (5+) with >=20% failures: legacy payload still degrades
    const largeLegacy: Stats = {
      completed: 6,
      succeeded: 4,
      failed: 2,
      worker_ms: { p50: 50_000, p95: 60_000 },
      command_ms: { p50: 45_000, p95: 55_000 },
      publication_ms: { p50: 20, p95: 20 },
      recent: [
        makeRecentRow(0, { nowMs, exit_code: 1, worker_ms: 50_000 }),
        makeRecentRow(1, { nowMs, exit_code: 0, worker_ms: 50_000 }),
      ],
    };
    const largeVerdict = evaluateSystemHealth(
      "ok",
      largeLegacy,
      hosts,
      [],
      mergeRecentCompleted(largeLegacy, hosts),
    );
    expect(largeVerdict.level).toBe("degraded");
  });

  it("renders worker faults and command failures distinctly in the mounted panel", async () => {
    const classifiedStats: Stats = {
      completed: 5,
      succeeded: 3,
      failed: 2,
      worker_faults: 0,
      command_failures: 2,
      worker_ms: { p50: 100_000, p95: 110_000 },
      command_ms: { p50: 90_000, p95: 100_000 },
      publication_ms: { p50: 20, p95: 25 },
      recent: [
        makeRecentRow(0, { nowMs, exit_code: 101, outcome_kind: OUTCOME_KIND.COMMAND_FAILED }),
        makeRecentRow(1, { nowMs, exit_code: 0, outcome_kind: OUTCOME_KIND.OK }),
      ],
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(mockStatsResponse(classifiedStats)),
    );

    const panel = document.createElement("div");
    const handle = mountAttestationStats(panel);
    await flush();
    handle.updateLive(
      makeHealthyHosts(now).map((h) => h.view),
      now,
    );

    expect(panel.textContent).toContain("System nominal");
    expect(panel.textContent).not.toContain("Intervention needed");
    expect(panel.textContent).toContain("Worker faults · 24h");
    expect(panel.textContent).toContain("2 command failed");
    expect(panel.textContent).toContain("Command pass rate: 60%");
  });

  it("renders Attestations table cells, tooltips, inspector stacks, and chart hover in local timezone rather than raw UTC ISO", async () => {
    const startedMs = Date.UTC(2026, 11, 3, 2, 15, 30);
    const finishedMs = startedMs + 42_000;
    const stats: Stats = {
      completed: 1,
      succeeded: 1,
      failed: 0,
      worker_ms: { p50: 42_000, p95: 42_000 },
      command_ms: { p50: 40_000, p95: 40_000 },
      publication_ms: { p50: 25, p95: 25 },
      recent: [
        makeRecentRow(0, {
          nowMs: finishedMs,
          started_unix_ms: startedMs,
          finished_unix_ms: finishedMs,
          worker_ms: 42_000,
          outcome_kind: OUTCOME_KIND.OK,
        }),
      ],
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(mockStatsResponse(stats)),
    );

    const panel = document.createElement("div");
    const handle = mountAttestationStats(panel);
    await flush();
    handle.updateLive(
      makeHealthyHosts(finishedMs / 1000).map((h) => h.view),
      finishedMs / 1000,
    );

    const rawStartUtc = toWireIsoUtc(startedMs);
    const rawEndUtc = toWireIsoUtc(finishedMs);

    // Table time cells display blessed local clock with timezone label and full local tooltip (never raw UTC ISO)
    const timeCells = [...panel.querySelectorAll<HTMLElement>("[data-attest='time-cell']")];
    expect(timeCells).toHaveLength(2);
    expect(timeCells[0]?.textContent).toBe(formatClock(startedMs));
    expect(timeCells[0]?.title).toBe(formatDateTimeTooltip(startedMs));
    expect(timeCells[0]?.title).not.toBe(rawStartUtc);
    expect(timeCells[1]?.textContent).toBe(formatClock(finishedMs));
    expect(timeCells[1]?.title).toBe(formatDateTimeTooltip(finishedMs));

    // Chart description identifies viewer timezone; hover tooltip shows blessed local clock range
    expect(panel.textContent).toContain(`local time ${formatTimeZoneLabel()}`);
    const bar = panel.querySelector<SVGGElement>("[data-attest='bar']");
    expect(bar).not.toBeNull();
    bar?.dispatchEvent(new Event("mouseenter"));
    const chartTip = panel.querySelector<HTMLElement>("[data-tooltip]");
    expect(chartTip?.textContent).toContain(formatClockRange(startedMs, finishedMs));

    // Expanding the completed row shows local clock + local date stack, never raw UTC ISO strings
    const inspectBtn = panel.querySelector<HTMLButtonElement>(
      "[data-attest-row^='recent:'] [data-attest='inspect']",
    );
    inspectBtn?.click();
    const stacks = [...panel.querySelectorAll<HTMLElement>("[data-attest='ts-stack']")];
    expect(stacks).toHaveLength(2);
    expect(stacks[0]?.querySelector("[data-ts='local']")?.textContent).toBe(formatClock(startedMs));
    expect(stacks[0]?.querySelector("[data-ts='date']")?.textContent).toBe(formatDate(startedMs));
    expect(stacks[0]?.title).toBe(formatDateTimeTooltip(startedMs));
    expect(panel.querySelector("[data-ts='utc']")).toBeNull();
    expect(panel.textContent).not.toContain(rawStartUtc);
    expect(panel.textContent).not.toContain(rawEndUtc);
  });

  it("enforces single-flight refreshStats, debounces search input, and cancels followup timer on hide", async () => {
    vi.useFakeTimers();
    const pendingResolvers: { resolve: (res: Response) => void; signal?: AbortSignal | null }[] =
      [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      return new Promise<Response>((resolve, reject) => {
        const entry = { resolve, signal: init?.signal ?? null };
        pendingResolvers.push(entry);
        init?.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const panel = document.createElement("div");
    document.body.append(panel);
    const handle = mountAttestationStats(panel);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Trigger a newer refresh before the initial one finishes; the older request is aborted.
    const secondRefresh = handle.refreshStats();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pendingResolvers[0]?.signal?.aborted).toBe(true);

    const newerStats: Stats = {
      completed: 7,
      succeeded: 7,
      failed: 0,
      worker_ms: { p50: 1000, p95: 2000 },
      command_ms: { p50: 900, p95: 1800 },
      publication_ms: { p50: 20, p95: 30 },
      recent: [
        makeRecentRow(0, { nowMs: 1_796_200_000_000, repo: "forge-ci/soldr" }),
        makeRecentRow(1, { nowMs: 1_796_200_000_000, repo: "forge-ci/bosn" }),
      ],
    };
    const staleStats: Stats = {
      completed: 99,
      succeeded: 99,
      failed: 0,
      worker_ms: { p50: 1000, p95: 2000 },
      command_ms: { p50: 900, p95: 1800 },
      publication_ms: { p50: 20, p95: 30 },
      recent: [],
    };
    pendingResolvers[1]?.resolve(mockStatsResponse(newerStats));
    pendingResolvers[0]?.resolve(mockStatsResponse(staleStats));
    await secondRefresh;
    await flush();

    // Newer response wins; stale aborted response never overwrites state.
    expect(panel.querySelectorAll("[data-attest-row^='recent:']")).toHaveLength(2);
    expect(panel.textContent).toContain("7 ok");
    expect(panel.textContent).not.toContain("99 ok");

    // Search input is debounced by 150ms.
    const search = panel.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).not.toBeNull();
    if (search !== null) {
      search.value = "bosn";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(panel.querySelectorAll("[data-attest-row^='recent:']")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(150);
    expect(panel.querySelectorAll("[data-attest-row^='recent:']")).toHaveLength(1);
    expect(panel.textContent).toContain("forge-ci/bosn");

    // Follow-up timer scheduled when an active run finishes is cancelled on hide.
    const activeNow = 1_796_200_000;
    handle.updateLive(
      [
        {
          id: "dell-fsx3mn2",
          label: "dell-fsx3mn2",
          online: true,
          lastSeen: activeNow,
          attestation: {
            running: 1,
            cpuPct: 30,
            observedAt: activeNow - 1,
            requests: [
              {
                command: "soldr lint",
                crate: "bosn",
                elapsedS: 5,
                cpuPct: 30,
                session: "c".repeat(32),
              },
            ],
          },
        },
      ],
      activeNow,
    );
    const callsBeforeFinish = fetchMock.mock.calls.length;
    handle.updateLive(
      [
        {
          id: "dell-fsx3mn2",
          label: "dell-fsx3mn2",
          online: true,
          lastSeen: activeNow + 5,
          attestation: {
            running: 0,
            cpuPct: 0,
            observedAt: activeNow + 4,
            requests: [],
          },
        },
      ],
      activeNow + 5,
    );
    expect(fetchMock.mock.calls.length).toBe(callsBeforeFinish + 1);
    handle.onHide();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock.mock.calls.length).toBe(callsBeforeFinish + 1);

    handle.dispose();
    panel.remove();
  });
});
