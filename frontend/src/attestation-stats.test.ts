// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { type HostAttestationView, mountAttestationStats, type Stats } from "./attestation-stats";

function mockStatsResponse(stats: Stats): Response {
  return new Response(JSON.stringify(stats), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function flush(): Promise<void> {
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
    expect(panel.querySelectorAll(".attest-active-row")).toHaveLength(18);
    expect(panel.textContent).toContain("forge-ci/soldr");
    expect(panel.textContent).toContain("abcdef0");
    expect(panel.textContent).toContain("dell-jw22zc3 unreachable");
    expect(panel.textContent).toContain("1 queued");
    expect(panel.textContent).toContain("No completed attestations in this 24-hour period.");

    // Open inline inspector on the first active row and confirm it persists across live updates
    const firstInspect = panel.querySelector<HTMLButtonElement>(".attest-inspect-btn");
    expect(firstInspect).not.toBeNull();
    firstInspect?.click();
    expect(panel.querySelector(".attest-inspector")).not.toBeNull();
    expect(panel.querySelector(".attest-output-panel")).not.toBeNull();
    expect(panel.textContent).toContain("warning: unused variable");

    handle.updateLive(hosts, now + 5);
    expect(panel.querySelector(".attest-output-panel")).not.toBeNull();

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

    expect(panel.querySelectorAll(".attest-active-row")).toHaveLength(0);
    expect(panel.querySelectorAll(".attest-completed-row")).toHaveLength(2);
    expect(panel.querySelector(".attest-latency-svg")).not.toBeNull();
    expect(panel.textContent).toContain("dell-jw22zc3 telemetry stale");
    expect(panel.textContent).toContain("Intervention needed");
    expect(panel.textContent).toContain("forge-ci/bosn");
    expect(panel.textContent).toContain("Exit 101");

    // Inspect the completed row to reveal its stdout/stderr snapshot
    const completedInspect = panel.querySelector<HTMLButtonElement>(
      ".attest-completed-row .attest-inspect-btn",
    );
    completedInspect?.click();
    expect(panel.textContent).toContain("Finished dev [unoptimized]");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
