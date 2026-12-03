// @vitest-environment happy-dom
import { expect, test } from "vitest";
import { toWireIsoUtc } from "../time";
import { aggregateProfiles, loadProfiles, renderProfiles } from "./memory-profiles";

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
