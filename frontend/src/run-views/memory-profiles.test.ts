// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import { toWireIsoUtc } from "../time";
import { readMemoryHistory, type MemoryEvent } from "./memory-history";
import { aggregateProfiles, loadProfiles, renderProfiles } from "./memory-profiles";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const path = ["forge-ci", "test"];
const observations = Array.from({ length: 20 }, (_, i) => ({
  job: i + 1,
  run: i + 100,
  attempt: 2,
  workflow: "CI / Linux",
  name: "Build",
  time: Date.UTC(2026, 10, 30, 0, i),
  mib: (i + 1) * 10,
}));
const last = observations[19];
if (last === undefined) throw new Error("Missing fixture job.");
const fixture = [
  ...observations,
  { ...last, time: last.time + 100, mib: 30 },
  { ...last, job: 21, workflow: "Release" },
];

test("computes nearest-rank percentiles over job peaks and keeps workflows separate", () => {
  const [build, release] = aggregateProfiles(fixture);
  expect(build).toMatchObject({ p50: 100, p95: 190, max: 200 });
  expect(build?.peaks).toHaveLength(20);
  expect(build?.peaks.at(-1)).toEqual(last);
  expect(release).toMatchObject({ p50: 200, p95: 200, max: 200 });
});

test("links summary stats to the drill-down and outliers to the exact job attempt", () => {
  const root = document.createElement("main");
  const profiles = aggregateProfiles(fixture);
  renderProfiles(root, path, profiles, "");
  const p95 = [...root.querySelectorAll("a")].find((a) => a.textContent === "190 MiB");
  expect(root.querySelector("table")?.textContent).toContain("p95 peak RSS");
  if (!p95) throw new Error("Missing p95 link.");
  const key = new URL(p95.href, "http://localhost").searchParams.get("profile");
  if (key === null) throw new Error("Missing job type in p95 link.");

  renderProfiles(root, path, profiles, key);
  expect(root.textContent).toContain("Peak RSS distribution");
  expect(root.textContent).toContain("Peak RSS by recent run");
  expect(root.querySelector("#outliers a")?.getAttribute("href")).toBe(
    "/v2/forge-ci/test/119/20?attempt=2",
  );
});

test("shows an empty state when Signal has no samples", () => {
  const root = document.createElement("main");
  renderProfiles(root, path, [], "");
  expect(root.textContent).toContain("No job memory samples");
  expect(root.querySelector("table")).toBeNull();
});

test("loads retained job memory events using the repository and job snapshot", async () => {
  const event = {
    v: 1,
    kind: "node.mem.sample",
    org: path[0],
    repo: path[1],
    run_id: 119,
    run_attempt: 2,
    job_id: 20,
    ts: toWireIsoUtc(last.time),
    data: { current_mib: 200 },
  };
  const frame = (data: object): string => `data: ${JSON.stringify(data)}\n\n`;
  const load = (resource: string): Promise<Response> => {
    if (resource === "/events")
      return Promise.resolve(new Response(frame(event) + frame({ ...event, repo: "other" })));
    expect(resource).toBe("/jobs/20");
    return Promise.resolve(
      Response.json({
        id: 20,
        run_id: 119,
        run_attempt: 2,
        workflow_name: last.workflow,
        name: last.name,
      }),
    );
  };
  expect(await loadProfiles(path, load)).toMatchObject([{ p95: 200, peaks: [last] }]);
});

test("renders a retained peak without waiting for the live Signal stream to close", async () => {
  let released = false;
  const history = new ReadableStream<Uint8Array>({
    start(controller): void {
      const sample = {
        v: 1,
        kind: "node.mem.sample",
        org: path[0],
        repo: path[1],
        run_id: last.run,
        run_attempt: last.attempt,
        job_id: last.job,
        ts: toWireIsoUtc(last.time),
        data: { current_mib: last.mib, expected_mib: 175 },
      };
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(sample)}\n\n`));
    },
    cancel(): void {
      released = true;
    },
  });
  const load = (resource: string): Promise<Response> =>
    Promise.resolve(
      resource === "/events"
        ? new Response(history)
        : Response.json({
            id: last.job,
            run_id: last.run,
            run_attempt: last.attempt,
            name: last.name,
            workflow_name: last.workflow,
          }),
    );
  expect(await loadProfiles(path, load)).toMatchObject([
    { p95: last.mib, peaks: [{ expected: 175 }] },
  ]);
  expect(released).toBe(true);
});

test("readMemoryHistory enforces hard replay wall-clock deadline on busy live streams with zero leaked timers", async () => {
  vi.useFakeTimers();
  let cancelled = false;
  let intervalId: ReturnType<typeof setInterval> | undefined;
  let seq = 0;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      intervalId = setInterval(() => {
        seq += 1;
        const sample = {
          v: 1,
          kind: "node.mem.sample",
          org: "forge-ci",
          repo: "test",
          job_id: seq,
          ts: toWireIsoUtc(last.time + seq * 1000),
          data: { current_mib: seq },
        };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(sample)}\n\n`));
      }, 200);
    },
    cancel(): void {
      cancelled = true;
      if (intervalId !== undefined) clearInterval(intervalId);
    },
  });

  const observed: MemoryEvent[] = [];
  const pending = readMemoryHistory(
    "forge-ci",
    () => Promise.resolve(new Response(stream)),
    (event) => {
      observed.push(event);
    },
    { maxReplayMs: 500, idleMs: 1000 },
  );

  await vi.advanceTimersByTimeAsync(600);
  await pending;

  expect(cancelled).toBe(true);
  expect(observed.length).toBeGreaterThan(0);
  expect(observed.length).toBeLessThanOrEqual(4);
  expect(vi.getTimerCount()).toBe(0);
});

test("readMemoryHistory enforces hard max event cap, bounds peaks/incidents, and yields cooperatively", async () => {
  const frames: string[] = [];
  // 10 distinct jobs with varying peaks
  for (let i = 1; i <= 10; i += 1) {
    frames.push(
      `data: ${JSON.stringify({
        v: 1,
        kind: "node.mem.sample",
        org: "forge-ci",
        repo: "test",
        job_id: i,
        ts: toWireIsoUtc(last.time + i * 1000),
        data: { current_mib: i * 10 },
      })}\n\n`,
    );
  }
  // 6 unique incidents + 2 duplicates
  for (let i = 1; i <= 6; i += 1) {
    const inc = {
      v: 1,
      id: `inc-${String(i)}`,
      kind: "vm.oom",
      org: "forge-ci",
      repo: "test",
      job_id: 100 + i,
      ts: toWireIsoUtc(last.time + i * 1000),
    };
    frames.push(`data: ${JSON.stringify(inc)}\n\n`);
    if (i <= 2) frames.push(`data: ${JSON.stringify(inc)}\n\n`);
  }

  // Advance performance.now() slightly per call to force cooperative yielding inside the chunk
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => {
    now += 3;
    return now;
  });
  const setTimeoutSpy = vi.spyOn(window, "setTimeout");

  const observed: MemoryEvent[] = [];
  await readMemoryHistory(
    "forge-ci",
    () => Promise.resolve(new Response(frames.join(""))),
    (event) => {
      observed.push(event);
    },
    { maxReplayMs: 10_000, maxReplayEvents: 100, maxPeaks: 4, maxIncidents: 3 },
  );

  // Cooperative yield must have scheduled at least one 0ms yield timer
  expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 0)).toBe(true);

  const peaks = observed.filter((event) => event.kind === "node.mem.sample");
  const incidents = observed.filter((event) => event.kind === "vm.oom");

  // Preserves top 4 highest peaks (jobs 7, 8, 9, 10 -> 70, 80, 90, 100 MiB)
  expect(peaks).toHaveLength(4);
  expect(peaks.map((e) => e.data?.current_mib)).toEqual([70, 80, 90, 100]);

  // Preserves newest 3 deduplicated incidents (inc-4, inc-5, inc-6)
  expect(incidents).toHaveLength(3);
  expect(incidents.map((e) => e.id)).toEqual(["inc-4", "inc-5", "inc-6"]);
});

test("readMemoryHistory stops at maxReplayEvents and cleans up timers on abort", async () => {
  vi.useFakeTimers();
  let cancelled = false;
  const payload = Array.from(
    { length: 40 },
    (_, i) =>
      `data: ${JSON.stringify({
        v: 1,
        kind: "node.mem.sample",
        org: "forge-ci",
        repo: "test",
        job_id: i + 1,
        ts: toWireIsoUtc(last.time + i * 1000),
        data: { current_mib: i + 1 },
      })}\n\n`,
  ).join("");

  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(new TextEncoder().encode(payload));
    },
    cancel(): void {
      cancelled = true;
    },
  });

  const observed: MemoryEvent[] = [];
  await readMemoryHistory(
    "forge-ci",
    () => Promise.resolve(new Response(stream)),
    (event) => {
      observed.push(event);
    },
    { maxReplayEvents: 10 },
  );

  expect(cancelled).toBe(true);
  expect(observed).toHaveLength(10);
  expect(vi.getTimerCount()).toBe(0);

  // Verify abort exits immediately without leaking the idle timer
  const abort = new AbortController();
  let abortCancelled = false;
  const stalled = new ReadableStream<Uint8Array>({
    cancel(): void {
      abortCancelled = true;
    },
  });
  const pending = readMemoryHistory(
    "forge-ci",
    () => Promise.resolve(new Response(stalled)),
    vi.fn(),
    { signal: abort.signal, idleMs: 5000, maxReplayMs: 10_000 },
  );
  await Promise.resolve();
  abort.abort();
  await pending;
  expect(abortCancelled).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
