// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { parseHosts } from "../../api";
import {
  buildActiveEntries,
  evaluateHost,
  evaluateSystemHealth,
  mergeRecentCompleted,
  type Stats,
} from "../../attestation-model";
import { attestationHosts, attestationStats } from "../fixtures/attestations";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { PipelinePanel } from "./pipeline-panel";
import { KpiCards, VerdictBanner } from "./summary";
import { fleetRows, kpiSpecs, stageRows, type SummaryInput } from "./summary-model";

afterEach(cleanup);

function input(withStats = true): SummaryInput {
  const evaluated = parseHosts(attestationHosts())
    .filter((status) => status.host.id !== "admin-droplet")
    .map((status) =>
      evaluateHost(
        {
          id: status.host.id,
          label: status.host.label,
          online: true,
          lastSeen: status.latest?.ts ?? null,
          attestation: status.latest?.attestation,
        },
        FIXTURE_NOW,
      ),
    );
  const stats: Stats | null = withStats ? attestationStats() : null;
  const active = buildActiveEntries(evaluated, FIXTURE_NOW);
  const completed = mergeRecentCompleted(stats, evaluated);
  const statsKind = withStats ? "ok" : "loading";
  const verdict = evaluateSystemHealth(statsKind, stats, evaluated, active, completed);
  return { stats, statsKind, evaluated, active, verdict };
}

test("the six cards summarize live work, the 24h window and delivery health", () => {
  const specs = kpiSpecs(input());
  expect(specs.map((spec) => [spec.label, spec.value, spec.tone])).toEqual([
    ["Active now", "2", undefined],
    ["Completed · 24h", "128", undefined],
    ["Worker faults · 24h", "1", "danger"],
    ["Over 2× p50", "2", "warn"],
    ["Duration p50 / p95", "1.5s / 6.2s", "ok"],
    ["Outbox & Signal", "Fault (3)", "danger"],
  ]);
  expect(specs[0]?.caption).toBe("2/2 workers · CPU 62%");
  expect(specs[2]?.caption).toBe("3 command failed · of 128");

  const loading = kpiSpecs(input(false));
  expect(loading[1]?.value).toBe("…");
  expect(loading[2]?.caption).toBe("Signal stats pending");
});

test("stage rows share the summed p50 and count live requests per stage", () => {
  const rows = stageRows(input().stats, input().active);
  expect(rows.map((row) => [row.label, row.activeCount, row.warn])).toEqual([
    ["Lock", 0, true],
    ["Prepare", 1, false],
    ["Execute", 1, false],
    ["Postprocess", 0, false],
    ["Publish", 0, false],
  ]);
  expect(rows[2]?.sharePct).toBeCloseTo(80, 0);
  // A tiny share still shows a sliver; a missing distribution shows none.
  expect(rows[0]?.sharePct).toBe(2);
  expect(stageRows(null, [])[0]).toMatchObject({ sharePct: 0, dist: "—" });
});

test("the fleet table flags a queued outbox and spells out a delivery fault", () => {
  const fleet = fleetRows(input().evaluated, FIXTURE_NOW);
  expect(fleet[0]).toMatchObject({
    state: "Reporting",
    version: "v0.9.64",
    outboxWarn: false,
    delivery: { kind: "text", text: "OK · 12s ago" },
  });
  expect(fleet[1]?.delivery).toEqual({
    kind: "fault",
    short: "HTTP 503",
    error: "POST /v1/attestations: HTTP 503 from signal",
  });

  const { container } = render(<PipelinePanel stages={[]} fleet={fleet} />);
  expect(container.querySelector("[data-label='Outbox'][data-warn]")?.textContent).toBe("3 queued");
  expect(container.querySelector("[data-attest='fault-row']")?.textContent).toBe(
    "dell-jw22zc3 delivery fault: POST /v1/attestations: HTTP 503 from signal",
  );
  cleanup();
  const empty = render(<PipelinePanel stages={[]} fleet={[]} />).container;
  expect(empty.querySelector("[data-attest='empty-cell']")?.getAttribute("colspan")).toBe("7");
});

test("cards with a view are toggle buttons; the verdict lists its findings", () => {
  const data = input();
  const onToggleView = vi.fn();
  const { container } = render(
    <KpiCards specs={kpiSpecs(data)} view="failed" onToggleView={onToggleView} />,
  );
  const buttons = [...container.querySelectorAll("button[data-ui=stat]")];
  expect(buttons).toHaveLength(4);
  expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual([
    "false",
    "false",
    "true",
    "false",
  ]);
  expect(container.querySelectorAll("div[data-ui=stat]")).toHaveLength(2);
  const slow = buttons[3];
  if (slow === undefined) throw new Error("no slow card");
  fireEvent.click(slow);
  expect(onToggleView).toHaveBeenCalledWith("slow");

  const banner = render(<VerdictBanner verdict={data.verdict} />).container;
  expect(
    banner.querySelector("[data-level='degraded'] [data-attest='verdict-icon']")?.textContent,
  ).toBe("✕");
  expect(banner.querySelectorAll("[data-attest='finding']")).toHaveLength(
    data.verdict.findings.length,
  );
});
