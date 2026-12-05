// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { diagnosticRow, withDiagnostic } from "../../run-views/diagnostics";
import type { Envelope } from "../../vendor/forge-events/types";
import { type DiagnosticRow, JobActivity, type JobActivityProps, OrgActivity } from "./activity";

afterEach(cleanup);

const base = { v: 1, source: "test", org: "forge-ci", ts: "2026-11-28T12:00:00Z" } as const;

test("only operator-relevant events become diagnostic rows, newest first and capped at fifty", () => {
  const assigned: Envelope = {
    ...base,
    id: "01",
    kind: "job.assigned",
    job_id: 8,
    data: { runner: "dell-jw22zc3-04" },
  };
  const log: Envelope = {
    ...base,
    id: "02",
    kind: "job.log",
    job_id: 8,
    data: { line: 1, text: "x" },
  };
  expect(diagnosticRow(log)).toBeUndefined();
  expect(diagnosticRow(assigned)).toEqual({
    id: "01",
    ts: base.ts,
    description: "Runner assigned: dell-jw22zc3-04",
  });
  let rows: readonly DiagnosticRow[] = [];
  for (let index = 0; index < 60; index += 1) {
    rows = withDiagnostic(rows, {
      id: String(index),
      ts: base.ts,
      description: `event ${String(index)}`,
    });
  }
  expect(rows).toHaveLength(50);
  expect(rows[0]?.description).toBe("event 59");
});

test("fleet activity stays hidden until an event arrives, and shows unparseable times as sent", () => {
  const view = render(<OrgActivity rows={[]} notice="" />);
  expect(view.container.querySelector("section")?.hidden).toBe(true);
  const rows = [
    { id: "2", ts: "not a time", description: "Toggle drain: On" },
    { id: "1", ts: base.ts, description: "dell-a: Hold lifted" },
  ];
  view.rerender(<OrgActivity rows={rows} notice="Activity may have gaps." />);
  expect(view.container.querySelector("section")?.hidden).toBe(false);
  const times = [...view.container.querySelectorAll("time")];
  expect(times.map((time) => time.getAttribute("datetime"))).toEqual(["not a time", base.ts]);
  expect(times[0]?.textContent).toBe("not a time");
  expect(times[0]?.hasAttribute("title")).toBe(false);
  expect(times[1]?.hasAttribute("title")).toBe(true);
  expect(view.container.querySelector('[role="status"]')?.textContent).toBe(
    "Activity may have gaps.",
  );
});

test("a job page shows status, transfers, the chart frame and steps; a step page only status", () => {
  const onChartHost = vi.fn();
  const props: JobActivityProps = {
    diagnostics: [],
    transfers: [],
    connection: "Connecting to Signal…",
    notice: "",
    timeline: { memorySummary: "No memory samples observed.", steps: [] },
    onChartHost,
  };
  const view = render(<JobActivity {...props} />);
  const strip = view.container.querySelector<HTMLElement>(
    '[aria-label="Observed artifact transfers"]',
  );
  expect(strip?.hidden).toBe(true);
  expect(view.container.querySelector("figcaption")?.textContent).toBe(
    "No memory samples observed.",
  );
  expect(onChartHost).toHaveBeenLastCalledWith(view.container.querySelector("figure > div"));
  expect(view.getByText("No step events observed.").hidden).toBe(false);

  view.rerender(
    <JobActivity
      {...props}
      connection="Connected to Signal"
      transfers={[{ mode: "peer-lan", key: "sccache" }]}
      timeline={{
        memorySummary: "Memory use, MiB · latest 512.0",
        steps: [{ number: 2, label: "2. Build · started", url: "/v2/o/r/7/8/2?attempt=1" }],
      }}
    />,
  );
  expect(strip?.hidden).toBe(false);
  expect(strip?.textContent).toBe("Artifactspeer-lan · sccache");
  expect(view.getByText("No step events observed.").hidden).toBe(true);
  expect(view.getByRole("link", { name: "2. Build · started" }).getAttribute("href")).toBe(
    "/v2/o/r/7/8/2?attempt=1",
  );

  view.rerender(<JobActivity {...props} diagnostics={null} timeline={null} />);
  expect(view.container.querySelector("figure")).toBeNull();
  expect(view.container.querySelector("section")).toBeNull();
  expect(view.container.querySelectorAll('[role="status"]')).toHaveLength(2);
});
