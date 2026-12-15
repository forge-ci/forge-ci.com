// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import { parseHosts, type HostPowerStatus } from "../../api";
import { buildCpuPowerTooltip, summarizeCpuPowerAt } from "../../cpu-accounting";
import type { NetworkDownloadsSummary } from "../../net-downloads";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { hostPower, runnerStatuses } from "../fixtures/hosts";
import { RunnerSummary } from "./runner-summary";
import { runnerSummary, type RunnerSummaryInput } from "./runner-summary-model";

afterEach(cleanup);

const EMPTY_DOWNLOADS: NetworkDownloadsSummary = {
  hasTelemetry: false,
  live: {
    hasTelemetry: false,
    totalRxBps: 0,
    totalCachedBps: 0,
    totalRxBytes: 0,
    totalCachedBytes: 0,
    items: [],
  },
  window: {
    hasTelemetry: false,
    totalRxBps: 0,
    totalCachedBps: 0,
    totalRxBytes: 0,
    totalCachedBytes: 0,
    items: [],
  },
  hoverMode: "unavailable",
  hoverItems: [],
};

function mergeDiagnostics(
  existing: unknown,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return typeof existing === "object" && existing !== null ? { ...existing, ...extra } : extra;
}

test("RunnerSummary renders per-host watts, power badge, and deduplicated Fleet Power & Circuit Budget strip", () => {
  const raw = runnerStatuses(FIXTURE_NOW);
  const [hostA, hostB, admin] = raw;
  if (hostA === undefined || hostB === undefined || admin === undefined) {
    throw new Error("missing runner fixtures");
  }
  const powerA = hostPower(FIXTURE_NOW);
  const powerB = hostPower(FIXTURE_NOW, {
    profile: "balanced",
    cpu_power_w: 238.6,
    cpu_cap_w: 240.0,
    chassis_power_w: 396.0,
    chassis_cap_w: 480.0,
    tdp_reduction_pct: 20.0,
    policy_drift: true,
  });

  const patched = [
    {
      ...hostA,
      power: powerA,
      latest:
        hostA.latest === null
          ? null
          : {
              ...hostA.latest,
              power: powerA,
              diagnostics: mergeDiagnostics(hostA.latest["diagnostics"], {
                cpu_power_w: 192.4,
                cpu_power_cap_w: 190.0,
                chassis_power_w: 324.0,
                cpu_freq_avg_mhz: 2380.0,
              }),
            },
    },
    {
      ...hostB,
      online: true,
      last_seen: FIXTURE_NOW,
      power: powerB,
      latest:
        hostB.latest === null
          ? null
          : {
              ...hostB.latest,
              ts: FIXTURE_NOW,
              power: powerB,
              diagnostics: mergeDiagnostics(hostB.latest["diagnostics"], {
                cpu_power_w: 238.6,
                cpu_power_cap_w: 240.0,
                chassis_power_w: 396.0,
                cpu_freq_avg_mhz: 2650.0,
              }),
            },
    },
    admin,
  ];

  const statuses = parseHosts(patched);
  const latest = statuses.flatMap((s) =>
    s.latest === null ? [] : [[s.host.id, s.latest] as const],
  );
  const powers = new Map<string, HostPowerStatus>(
    statuses.flatMap((s) => (s.power === undefined ? [] : [[s.host.id, s.power] as const])),
  );

  const input: RunnerSummaryInput = {
    hosts: statuses.map((s) => s.host),
    runnerHosts: ["dell-fsx3mn2", "dell-jw22zc3"],
    runnerSamples: new Map(latest),
    samples: new Map(latest.map(([id, sample]) => [id, [sample]])),
    hardware: new Map(
      statuses.flatMap((s) => (s.hardware === undefined ? [] : [[s.host.id, s.hardware] as const])),
    ),
    deployModes: new Map(),
    powers,
    adminJobs: statuses.find((s) => s.adminJobs !== undefined)?.adminJobs,
    downloads: () => EMPTY_DOWNLOADS,
    now: FIXTURE_NOW,
  };

  const view = runnerSummary(input);
  expect(view.loads[0]?.detail).toContain("83.0 °C · 192 W");
  expect(view.loads[0]?.power?.pill.label).toBe("Eco · 192 W");
  expect(view.loads[1]?.power?.pill).toEqual({
    tone: "warn",
    icon: "▲",
    label: "Balanced · 239 W",
  });
  expect(view.fleetPower).toEqual({
    reportingHosts: 2,
    cpuPowerText: "431 W",
    chassisPowerText: "720 W",
    circuitText: "lab-15a-west (1440 W max)",
    circuitHeadroomText: "50% headroom",
    circuitWarn: false,
    tdpReductionText: "-28% TDP (170 W saved)",
    driftedHosts: 1,
  });

  const { container } = render(<RunnerSummary {...view} />);
  const strip = container.querySelector('[data-ui="fleet-power-strip"]');
  expect(strip).not.toBeNull();
  expect(strip?.textContent).toContain("431 W");
  expect(strip?.textContent).toContain("720 W");
  expect(strip?.textContent).toContain("50% headroom");
  expect(strip?.textContent).toContain("1 host drifted");

  const powerPoints = summarizeCpuPowerAt(input.hosts, input.samples, FIXTURE_NOW, powers);
  expect(powerPoints).toHaveLength(2);
  const tooltip = buildCpuPowerTooltip(powerPoints);
  expect(tooltip?.textContent).toContain("192 W / 190 W cap (TDP 300 W)");
  expect(tooltip?.textContent).toContain("avg 2380 MHz");
  expect(tooltip?.textContent).toContain("chassis 324 W");
});
