// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import { parseUtcTimestampMs } from "../time";
import { follow } from "../vendor/forge-events/client";
import { mountIsland } from "../app/island";
import { ArtifactTransferChips } from "../app/run-views/artifact-transfers";
import { renderView } from "../app/run-views/snapshot-view";
import { parseArtifactTransferLine, type ArtifactTransfer } from "./artifact-transfers";
import { isNewerProjection, loadView, replaceLiveView } from "./views";
import { readLogs, watchJob } from "./feed";

function renderArtifactTransferChip(transfer: ArtifactTransfer): HTMLElement {
  const host = document.createElement("div");
  mountIsland(host, ArtifactTransferChips).render({ transfers: [transfer] });
  const chip = host.querySelector<HTMLElement>(".artifact-chip");
  if (chip === null) throw new Error("no chip rendered");
  return chip;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("a newer Signal snapshot replaces the cached projection and stale snapshots are ignored", () => {
  const initial = { kind: "org", path: ["forge-ci"], repos: ["removed"], seq: "001" } as const;
  const current = replaceLiveView(
    { ...initial, path: [...initial.path], repos: [...initial.repos] },
    '{"seq":"002","state":{"repos":["current"]}}',
  );
  expect(current).toEqual({ kind: "org", path: ["forge-ci"], repos: ["current"], seq: "002" });
  expect(isNewerProjection("001", current.seq)).toBe(false);
  expect(isNewerProjection("002", current.seq)).toBe(false);
  expect(isNewerProjection("003", current.seq)).toBe(true);
});

const run = {
  id: 6,
  name: "CI",
  status: "completed",
  run_attempt: 1,
  html_url: "https://github.com/forge-ci/test/actions/runs/6",
  head_sha: "abc",
};
const job = {
  id: 7,
  run_id: 6,
  run_attempt: 1,
  name: "Build",
  status: "completed",
  html_url: "https://github.com/forge-ci/test/actions/runs/6/job/7",
  runner_id: 8,
  runner_name: "runner-1",
};
const snapshots = new Map<string, unknown>([
  ["/orgs/forge-ci/repos", { org: "forge-ci", repos: ["test"] }],
  ["/orgs/forge-ci/repos/test", { org: "forge-ci", repo: "test", runs: [run] }],
  ["/runs/6", { org: "forge-ci", repo: "test", run, jobs: [job] }],
  ["/jobs/7", job],
]);

test.each([
  ["forge-ci", "test"],
  ["forge-ci/test", "CI"],
  ["forge-ci/test/6", "Build"],
  ["forge-ci/test/6/7", "Memory timeline"],
  ["forge-ci/test/6/7/1", "Step 1"],
])("renders %s from Signal snapshots", async (path, label) => {
  const view = await loadView(path.split("/"), (resource) =>
    Promise.resolve(Response.json(snapshots.get(resource))),
  );
  const root = document.createElement("main");
  renderView(root, view);
  expect(root.textContent).toContain(label);
  if (path.endsWith("/7")) {
    expect([...root.querySelectorAll("a")].map((link) => link.href)).toEqual(
      expect.arrayContaining([
        job.html_url,
        run.html_url,
        "https://github.com/forge-ci/test/commit/abc",
        "https://github.com/forge-ci/test/settings/actions/runners/8",
      ]),
    );
  }
});

test("appends step events in order and resumes after disconnect without duplicates", async () => {
  const abort = new AbortController();
  const headers: (string | null)[] = [];
  const frame = (id: string, kind: string, data: unknown): string =>
    `id: ${id}\ndata: ${JSON.stringify({ id, v: 1, job_id: 7, kind, data })}\n\n`;
  const step = frame("a", "job.step", { number: 1, name: "Compile", status: "started" });
  const first = frame("b", "job.log", { line: 1, text: "first" });
  const lines: string[] = [];
  const fetcher: typeof fetch = vi.fn<typeof fetch>((_input, init) => {
    headers.push(new Headers(init?.headers).get("Last-Event-ID"));
    return Promise.resolve(
      new Response(
        headers.length === 1
          ? "retry: 0\n\n" + step + first
          : first + frame("c", "job.log", { line: 2, text: "second" }),
      ),
    );
  });
  await watchJob("/events", 7, {
    fetch: fetcher,
    signal: abort.signal,
    onLine: (number, line) => {
      expect(number).toBe(1);
      lines.push(line);
      if (lines.length === 2) abort.abort();
    },
  });
  expect(headers).toEqual([null, "b"]);
  expect(lines).toEqual(["first", "second"]);
});

test("trims stored chunks by UTF-8 byte offset and labels gaps", async () => {
  const load = vi.fn<(path: string) => Promise<Response>>(() =>
    Promise.resolve(
      Response.json({
        chunks: [
          { offset: 0, data: "éa" },
          { offset: 5, data: "b", dropped: 2 },
        ],
        next: 6,
        eof: true,
      }),
    ),
  );
  const output: string[] = [];
  const page = await readLogs(load, 7, 2, (text) => {
    output.push(text);
  });
  expect(load).toHaveBeenCalledWith("/jobs/7/log?from=2");
  expect(output.join("")).toBe("a\n[2 bytes missing]\nb");
  expect(page).toMatchObject({ next: 6, eof: true });
});

test("reports feed gaps and reads both memory sample formats", async () => {
  const abort = new AbortController();
  const ts = "2026-11-30T00:00:00Z";
  const events = [
    { id: "a", kind: "mem.sample", data: { rss_bytes: 2097152 }, job_id: 7 },
    { id: "b", kind: "resync", data: { skipped: 1 } },
    { id: "c", kind: "node.mem.sample", data: { current_mib: 3 }, job_id: 7 },
  ];
  const payload = events
    .map((event) => `data: ${JSON.stringify({ ...event, v: 1, ts })}\n\n`)
    .join("");
  const samples: number[] = [];
  const resync = vi.fn();
  await watchJob("/events", 7, {
    fetch: () => Promise.resolve(new Response(payload)),
    signal: abort.signal,
    onLine: vi.fn(),
    onResync: resync,
    onMemory: (time, mib) => {
      expect(time).toBe(parseUtcTimestampMs(ts));
      samples.push(mib);
      if (samples.length === 2) abort.abort();
    },
  });
  expect(samples).toEqual([2, 3]);
  expect(resync).toHaveBeenCalledWith(1);
});

test("parses [forge-artifact] lines and renders transfer chips on job and run views", async () => {
  const transfer = parseArtifactTransferLine(
    "2026-12-01T12:00:00Z [forge-artifact] mode=stream-spool key=dist-linux handoff_ms=24 bytes=2097152 sha256_ok=true",
  );
  expect(transfer).toEqual({
    mode: "stream-spool",
    key: "dist-linux",
    handoff_ms: 24,
    bytes: 2_097_152,
    sha256_ok: true,
  });
  expect(parseArtifactTransferLine("ordinary build line")).toBeNull();

  const jobWithTransfers = {
    ...job,
    artifact_transfers: [
      {
        mode: "stream-spool",
        key: "dist-linux",
        handoff_ms: 24,
        bytes: 2_097_152,
        sha256_ok: true,
      },
      { mode: "redirect-r2", key: "symbols", handoff_ms: 140, bytes: 524_288, sha256_ok: true },
      { mode: "fallback", key: "docs", handoff_ms: 350, bytes: 4096, sha256_ok: false },
    ],
  };
  const customSnapshots = new Map<string, unknown>([
    ["/runs/6", { org: "forge-ci", repo: "test", run, jobs: [jobWithTransfers] }],
    ["/jobs/7", jobWithTransfers],
  ]);
  const jobView = await loadView(["forge-ci", "test", "6", "7"], (resource) =>
    Promise.resolve(Response.json(customSnapshots.get(resource))),
  );
  const root = document.createElement("main");
  renderView(root, jobView);
  const chips = root.querySelectorAll(".artifact-chip");
  expect(chips).toHaveLength(3);
  expect(root.textContent).toContain("stream-spool · dist-linux · 24 ms · 2.0 MiB");
  expect(root.textContent).toContain("redirect-r2 · symbols · 140 ms · 512 KiB");
  expect(root.textContent).toContain("fallback · docs · 350 ms · 4.0 KiB · sha256 mismatch");

  const runView = await loadView(["forge-ci", "test", "6"], (resource) =>
    Promise.resolve(Response.json(customSnapshots.get(resource))),
  );
  const runRoot = document.createElement("main");
  renderView(runRoot, runView);
  expect(runRoot.querySelectorAll(".artifact-chip")).toHaveLength(3);
});

test("styles and tooltips all 6 artifact transfer modes distinctly", () => {
  const cases = [
    ["local-lan", "artifact-chip-lan", "Local NVMe LAN cache hit"],
    ["peer-lan", "artifact-chip-peer", "Cross-host LAN peer cache hit"],
    ["direct-r2", "artifact-chip-direct-r2", "Direct-to-R2 upload bypass"],
    ["stream-spool", "artifact-chip-stream", "Cut-through relay spool stream"],
    ["redirect-r2", "artifact-chip-r2", "Cloudflare R2 presigned redirect"],
    ["fallback", "artifact-chip-fallback", "Fallback artifact transfer"],
  ] as const;

  for (const [mode, expectedClass, expectedTooltip] of cases) {
    const parsed = parseArtifactTransferLine(
      `[forge-artifact] mode=${mode} key=dist-bin handoff_ms=12 bytes=1048576 sha256_ok=true`,
    );
    expect(parsed).toEqual({
      mode,
      key: "dist-bin",
      handoff_ms: 12,
      bytes: 1_048_576,
      sha256_ok: true,
    });
    if (parsed === null) throw new Error("expected parsed transfer");
    const chip = renderArtifactTransferChip(parsed);
    expect(chip.classList.contains("artifact-chip")).toBe(true);
    expect(chip.classList.contains(expectedClass)).toBe(true);
    expect(chip.classList.contains("artifact-chip-warn")).toBe(false);
    expect(chip.title).toContain("dist-bin");
    expect(chip.title).toContain(mode);
    expect(chip.title).toContain(expectedTooltip);
    expect(chip.textContent).toBe(`${mode} · dist-bin · 12 ms · 1.0 MiB`);
  }

  // Unknown mode keeps base chip class without throwing, even for Object.prototype names.
  const unknownChip = renderArtifactTransferChip({ mode: "toString" });
  expect(unknownChip.className).toBe("artifact-chip");
  expect(unknownChip.title).toBe("Artifact transfer (toString)");
});

test("follow yields cooperatively during large SSE replay bursts and aborts mid-chunk", async () => {
  const abort = new AbortController();
  const payload = Array.from(
    { length: 300 },
    (_, i) =>
      `id: ${String(i + 1).padStart(4, "0")}\ndata: ${JSON.stringify({
        id: String(i + 1).padStart(4, "0"),
        v: 1,
        job_id: 7,
        kind: "job.log",
        data: { line: i + 1, text: `line ${String(i + 1)}` },
      })}\n\n`,
  ).join("");

  const setTimeoutSpy = vi.spyOn(window, "setTimeout");
  let received = 0;

  await follow("/events", {
    signal: abort.signal,
    fetch: () => Promise.resolve(new Response(payload)),
    onEvent: () => {
      received += 1;
      if (received === 200) abort.abort();
    },
  });

  expect(received).toBe(200);
  // Must have yielded at least once at the 128-frame boundary before reaching frame 200
  expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 0)).toBe(true);
});

test("follow reconnect backoff sleep aborts immediately with zero dangling timers", async () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  const onError = vi.fn();

  const running = follow("/events", {
    signal: abort.signal,
    retryMs: 60_000,
    fetch: () => Promise.resolve(new Response("boom", { status: 500 })),
    onEvent: vi.fn(),
    onError,
  });

  await vi.waitFor(() => {
    expect(onError).toHaveBeenCalledTimes(1);
  });
  expect(vi.getTimerCount()).toBe(1);

  abort.abort();
  await running;
  expect(vi.getTimerCount()).toBe(0);
});
