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

  it("shows >16 simultaneous active requests, pipeline stages, stale/unreachable workers, and stdout/stderr snapshots", async () => {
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
      elapsedS: 10 + index,
      cpuPct: 4.5,
      session: index.toString(16).padStart(32, "a"),
      kind: "paired" as const,
      action: "cargo-clippy",
      target: "x86_64-unknown-linux-gnu",
      stage: index === 0 ? "prepare" : "command",
      stageElapsedS: 3,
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
    expect(panel.querySelectorAll(".attest-request-card")).toHaveLength(18);
    expect(panel.textContent).toContain("dell-jw22zc3 (unreachable)");
    expect(panel.textContent).toContain("Attestation pipeline");
    expect(panel.textContent).toContain("1 queued");
    expect(panel.textContent).toContain("No completed attestations in this period.");

    // Open stdout/stderr snapshot on the first card and confirm it persists across live updates
    const firstToggle = panel.querySelector<HTMLButtonElement>(".attest-output-toggle");
    expect(firstToggle).not.toBeNull();
    firstToggle?.click();
    expect(panel.querySelector(".attest-output-panel")).not.toBeNull();
    expect(panel.textContent).toContain("warning: unused variable");

    handle.updateLive(hosts, now + 5);
    expect(panel.querySelector(".attest-output-panel")).not.toBeNull();

    // Now finish all requests and verify /api/attestation-stats is refreshed automatically
    const populatedStats: Stats = {
      completed: 1,
      succeeded: 1,
      failed: 0,
      worker_ms: { p50: 1400, p95: 1400 },
      command_ms: { p50: 1200, p95: 1200 },
      publication_ms: { p50: 15, p95: 15 },
      lock_ms: { p50: 2, p95: 2 },
      preparation_ms: { p50: 18, p95: 18 },
      postprocessing_ms: { p50: 5, p95: 5 },
      recent: [
        {
          worker: "dell-fsx3mn2",
          session: "0".padStart(32, "a"),
          action: "cargo-clippy",
          target: "x86_64-unknown-linux-gnu",
          exit_code: 0,
          started_unix_ms: (now - 10) * 1000,
          worker_ms: 1400,
          command_ms: 1200,
          publication_ms: 15,
          lock_ms: 2,
          preparation_ms: 18,
          postprocessing_ms: 5,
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
                exitCode: 0,
                startedAt: now - 10,
                finishedAt: now + 8,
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
    expect(panel.querySelectorAll(".attest-request-card")).toHaveLength(0);
    expect(panel.textContent).toContain("dell-jw22zc3 (stale");
    expect(panel.textContent).toContain("1 in 24h");
    expect(panel.textContent).toContain("Finished dev [unoptimized]");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
