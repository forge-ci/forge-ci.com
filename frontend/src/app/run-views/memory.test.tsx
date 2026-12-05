// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import type { Incident } from "../../run-views/memory-history";
import { aggregateProfiles } from "../../run-views/memory-profiles";
import { FleetMemory } from "./fleet-memory";
import { MemoryProfiles } from "./memory-profiles";

afterEach(cleanup);

const path = ["forge-ci", "test"];
const observations = Array.from({ length: 20 }, (_, i) => ({
  job: i + 1,
  run: i + 100,
  attempt: 2,
  workflow: "CI / Linux",
  name: "Build",
  time: Date.UTC(2026, 10, 30, 0, i),
  mib: (i + 1) * 10,
  expected: 175,
  maximum: 195,
}));

function incident(kind: Incident["kind"], id: string, job?: number): Incident {
  return {
    kind,
    day: "2026-11-30",
    event: {
      id,
      ts: "2026-11-30T00:00:00Z",
      ...(job === undefined ? {} : { repo: "test", run_id: 119, run_attempt: 2, job_id: job }),
    },
  };
}

function texts(root: ParentNode, selector: string): (string | null)[] {
  return [...root.querySelectorAll(selector)].map((node) => node.textContent);
}

test("links summary stats to the drill-down and outliers to the exact job attempt", () => {
  const profiles = aggregateProfiles(observations);
  const { container, rerender } = render(
    <MemoryProfiles path={path} profiles={profiles} profileKey="" />,
  );
  const p95 = [...container.querySelectorAll("a")].find((a) => a.textContent === "190 MiB");
  expect(container.querySelector("table")?.textContent).toContain("p95 peak RSS");
  if (!p95) throw new Error("Missing p95 link.");
  expect(p95.getAttribute("href")).toMatch(/#outliers$/);
  const key = new URL(p95.href, "http://localhost").searchParams.get("profile");
  if (key === null) throw new Error("Missing job type in p95 link.");
  expect(texts(container, "tbody td")).toEqual([
    "100 MiB",
    "190 MiB",
    "200 MiB",
    "20",
    "20",
    "3 / 20 (15.0%)",
    "1",
    "0",
    "0",
  ]);

  rerender(<MemoryProfiles path={path} profiles={profiles} profileKey={key} />);
  expect(container.querySelector("nav")?.textContent).toBe("forge-ci/test / Memory profiles");
  expect(container.textContent).toContain("Peak RSS distribution");
  expect(container.textContent).toContain("Peak RSS by recent run");
  expect(container.querySelector("#outliers a")?.getAttribute("href")).toBe(
    "/v2/forge-ci/test/119/20?attempt=2",
  );
});

test("a job is listed with the budgets it went over; the over-expected list leaves the violation out", () => {
  const profiles = aggregateProfiles(observations);
  const key = profiles[0]?.key ?? "";
  const { container } = render(<MemoryProfiles path={path} profiles={profiles} profileKey={key} />);
  const violation =
    "Run 119 · job 20 · 200 MiB · Over expected budget (175 MiB) · Memory contract violation (195 MiB maximum)";
  expect(texts(container, "#outliers li")).toEqual([
    violation,
    "Run 118 · job 19 · 190 MiB · Over expected budget (175 MiB)",
  ]);
  expect(texts(container, "#sampled-jobs li")).toHaveLength(20);
  expect(texts(container, "#over-expected + ul li")).toEqual([
    "Run 119 · job 20 · 200 MiB · Over expected budget (175 MiB)",
    "Run 118 · job 19 · 190 MiB · Over expected budget (175 MiB)",
    "Run 117 · job 18 · 180 MiB · Over expected budget (175 MiB)",
  ]);
  expect(texts(container, "#over-maximum + ul li")).toEqual([violation]);
  expect(container.querySelector("#suspensions + p")?.textContent).toBe("No matching jobs.");
  // One marker per budget on each recent run, placed on the shared scale.
  const markers = container.querySelectorAll<HTMLElement>(".profile-limit-maximum[title]");
  expect(markers).toHaveLength(20);
  expect(markers[0]?.title).toBe("Maximum budget 195 MiB");
  expect(markers[0]?.style.left).toBe("97.5%");
  expect(texts(container, "figure + ul li")).toEqual([
    "Expected budget 175 MiB",
    "Maximum budget 195 MiB",
  ]);
});

test("shows an empty state when Signal has no samples or the profile is unknown", () => {
  const { container, rerender } = render(
    <MemoryProfiles path={path} profiles={[]} profileKey="" />,
  );
  expect(container.textContent).toContain("No job memory samples");
  expect(container.querySelector("table")).toBeNull();
  rerender(
    <MemoryProfiles path={path} profiles={aggregateProfiles(observations)} profileKey="gone" />,
  );
  expect(container.querySelector("h1")?.textContent).toBe("Memory profiles");
  expect(container.textContent).toContain("No job memory samples");
  expect(container.querySelector("table")).toBeNull();
});

test("fleet memory links each count to the list of its incidents", () => {
  const groups = [
    {
      host: "dell-a",
      day: "2026-11-30",
      incidents: [incident("oom", "1", 20), incident("oom", "2")],
    },
    { host: "dell-b", day: "2026-11-29", incidents: [incident("suspension", "3", 20)] },
  ];
  const { container } = render(<FleetMemory org="forge-ci" groups={groups} />);
  expect(texts(container, "tbody tr")).toEqual(["2026-11-30dell-a02", "2026-11-29dell-b10"]);
  expect(texts(container, "h2")).toEqual([
    "OOM kills · dell-a · 2026-11-30",
    "Suspensions · dell-b · 2026-11-29",
  ]);
  expect(container.querySelector("tbody a")?.getAttribute("href")).toBe("#fleet-0-oom");
  const sources = container.querySelector("#fleet-0-oom + ul");
  expect(sources?.querySelector("a")?.getAttribute("href")).toBe(
    "/v2/forge-ci/test/119/20?attempt=2",
  );
  expect(sources?.querySelector("a")?.textContent).toBe("test / run 119 · job 20");
  expect(sources?.querySelector("li:last-child")?.textContent).toMatch(/ · Run unavailable$/);
  expect(sources?.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-30T00:00:00Z");
});

test("fleet memory without incidents says so and renders no table", () => {
  const { container } = render(<FleetMemory org="forge-ci" groups={[]} />);
  expect(container.querySelector("p")?.textContent).toBe(
    "No memory incidents retained by Signal for this organization.",
  );
  expect(container.querySelector("table")).toBeNull();
});
