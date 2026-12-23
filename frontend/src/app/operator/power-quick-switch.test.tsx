// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import { applyEfficiencyReadout } from "../../splash";
import { applyHostPowerPreset, parseFleetPowerPolicy, POWER_PRESETS } from "./power-policy";
import { PowerQuickSwitch } from "./power-quick-switch";

afterEach(cleanup);

const SAMPLE_FLEET_YAML = `# Canonical fleet policy
power_circuits:
  - name: lab-15a-west
    breaker_amps: 15
    voltage: 120
    max_continuous_watts: 1440
    hosts: [dell-fsx3mn2, dell-jw22zc3]

hosts:
  - name: dell-fsx3mn2 # runner 1
    role: dell-build
    power:
      profile: eco # stay quiet
      baseline_tdp_watts: 300
      sockets: 2
      cpu:
        rapl_pkg_watts: 95 # PL1
        rapl_short_term_watts: 110
        governor: performance
      chassis:
        power_cap_watts: 392
        c_states: true
    lanes:
      - name: obs-rust
  - name: dell-jw22zc3 # runner 2
    role: dell-build
    power:
      profile: eco
      baseline_tdp_watts: 300
      sockets: 2
      cpu:
        rapl_pkg_watts: 95
        rapl_short_term_watts: 110
      chassis:
        power_cap_watts: 392
    lanes:
      - name: obs-rust
`;

test("parseFleetPowerPolicy extracts hosts and circuit budget and applyHostPowerPreset preserves comments", () => {
  const parsed = parseFleetPowerPolicy(SAMPLE_FLEET_YAML);
  expect(parsed.hosts).toHaveLength(2);
  expect(parsed.hosts[0]).toMatchObject({
    name: "dell-fsx3mn2",
    profile: "eco",
    raplPkgWatts: 95,
    chassisPowerCapWatts: 392,
  });
  expect(parsed.circuits).toEqual([
    {
      name: "lab-15a-west",
      maxContinuousWatts: 1440,
      hosts: ["dell-fsx3mn2", "dell-jw22zc3"],
      combinedChassisCapWatts: 784,
      overBudget: false,
    },
  ]);

  const balanced = POWER_PRESETS[1];
  if (balanced === undefined) throw new Error("missing balanced preset");
  const patched = applyHostPowerPreset(SAMPLE_FLEET_YAML, "dell-fsx3mn2", balanced);
  expect(patched).toContain("# Canonical fleet policy");
  expect(patched).toContain("profile: balanced # stay quiet");
  expect(patched).toContain("rapl_pkg_watts: 120 # PL1");
  expect(patched).toContain("rapl_short_term_watts: 140");
  expect(patched).toContain("power_cap_watts: 480");
  // Second host remains untouched.
  const reparsed = parseFleetPowerPolicy(patched);
  expect(reparsed.hosts[0]?.profile).toBe("balanced");
  expect(reparsed.hosts[1]?.profile).toBe("eco");
  expect(reparsed.circuits[0]?.combinedChassisCapWatts).toBe(872);
});

test("PowerQuickSwitch updates YAML buffer when operator clicks a preset button", () => {
  let latestSource = SAMPLE_FLEET_YAML;
  const { container, rerender } = render(
    <PowerQuickSwitch
      source={latestSource}
      disabled={false}
      onUpdateSource={(next) => {
        latestSource = next;
      }}
    />,
  );
  expect(container.querySelector('[data-ui="power-circuit-summary"]')?.textContent).toContain(
    "784 W / 1440 W continuous",
  );
  const perfBtn = container.querySelector(
    'tr[data-power-host="dell-fsx3mn2"] button[data-power-preset="performance"]',
  );
  if (perfBtn === null) throw new Error("missing performance preset button");
  fireEvent.click(perfBtn);

  expect(latestSource).toContain("profile: performance");
  expect(latestSource).toContain("rapl_pkg_watts: 150");
  expect(latestSource).toContain("power_cap_watts: 600");

  rerender(
    <PowerQuickSwitch
      source={latestSource}
      disabled={false}
      onUpdateSource={(next) => {
        latestSource = next;
      }}
    />,
  );
  expect(container.querySelector('[data-ui="power-circuit-summary"]')?.textContent).toContain(
    "992 W / 1440 W continuous",
  );
});

test("Public splash efficiency readout hides when zero hosts report and renders live metrics otherwise", () => {
  const section = document.createElement("section");
  section.hidden = true;
  const headline = document.createElement("div");
  headline.setAttribute("data-efficiency-headline", "");
  const detail = document.createElement("div");
  detail.setAttribute("data-efficiency-detail", "");
  section.append(headline, detail);

  expect(
    applyEfficiencyReadout(section, {
      observed_at: 1_797_324_000,
      reporting_hosts: 0,
      total_cpu_power_w: 0,
      total_cpu_cap_w: null,
      total_baseline_tdp_w: null,
      watts_saved_w: null,
      avg_tdp_reduction_pct: null,
      total_chassis_power_w: null,
      circuit_max_continuous_w: null,
      circuit_headroom_pct: null,
      circuit_headroom_warn_pct: 20,
      circuit_headroom_warn: false,
      avg_peak_cpu_temp_c: null,
      profiles: {},
    }),
  ).toBe(false);
  expect(section.hidden).toBe(true);

  expect(
    applyEfficiencyReadout(section, {
      observed_at: 1_797_324_000,
      reporting_hosts: 2,
      total_cpu_power_w: 385,
      total_cpu_cap_w: 380,
      total_baseline_tdp_w: 600,
      watts_saved_w: 220,
      avg_tdp_reduction_pct: 36.7,
      total_chassis_power_w: 648,
      circuit_max_continuous_w: 1440,
      circuit_headroom_pct: 55,
      circuit_headroom_warn_pct: 20,
      circuit_headroom_warn: false,
      avg_peak_cpu_temp_c: 78.5,
      profiles: { eco: 2 },
    }),
  ).toBe(true);
  expect(section.hidden).toBe(false);
  expect(headline.textContent).toBe("648 W wall · 385 W CPU · -37% TDP");
  expect(detail.textContent).toContain("220 W under baseline TDP");
  expect(detail.textContent).toContain("55% circuit headroom");
  expect(detail.textContent).toContain("78.5 °C avg peak");
  expect(detail.textContent).toContain("2 hosts (2 Eco)");
});
