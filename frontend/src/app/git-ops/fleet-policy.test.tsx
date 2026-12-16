// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import type { FleetPolicyPayload } from "../../git-ops/schemas";
import { FleetPolicy, type FleetPolicyProps } from "./fleet-policy";
import { FleetTable } from "./fleet-table";

afterEach(cleanup);

function basePolicy(hosts: FleetPolicyPayload["hosts"]): FleetPolicyPayload {
  return {
    always_drain_before_update: true,
    update_deadline_minutes: 90,
    max_request_deadline_minutes: 360,
    signal_policy_hash: "sha256:test-policy",
    config_drift: null,
    hosts,
  };
}

function policyProps(data: FleetPolicyPayload): FleetPolicyProps {
  return {
    data,
    alert: null,
    action: "drain",
    initialDeadline: 90,
    confirmText: null,
    receipt: "",
    submitting: false,
    formRevision: 0,
    onRetry: vi.fn(),
    onActionChange: vi.fn(),
    onEdit: vi.fn(),
    onSubmit: vi.fn<FleetPolicyProps["onSubmit"]>(() => "sent"),
    onCancelConfirm: vi.fn(),
  };
}

test("FleetPolicy and FleetTable render no static badges or callout when no static lanes exist", () => {
  const data = basePolicy([
    {
      host: "dell-fsx3mn2",
      state: "serving",
      drain: null,
      deploy: null,
      busy: 4,
      capacity: 16,
      queued: 0,
      lanes: [
        {
          host: "dell-fsx3mn2",
          lane: "forge-ci",
          age_s: 5,
          busy: 4,
          starting: 0,
          max: 16,
          queued: 0,
          hold: null,
        },
      ],
      static_lanes: [],
      health_red_reasons: [],
    },
  ]);
  const { container } = render(<FleetPolicy {...policyProps(data)} />);
  expect(container.querySelector('[data-testid="fleet-static-lanes-callout"]')).toBeNull();
  expect(container.querySelector("[data-static-badge]")).toBeNull();
  expect(container.querySelector('[data-ops="static-lane-chip"]')).toBeNull();
});

test("FleetTable and FleetPolicy show STATIC badges, status pills, tooltips, and graduation links", () => {
  const installUrl = "https://github.com/apps/forge-quick-runners/installations/new";
  const data = basePolicy([
    {
      host: "dell-fsx3mn2",
      state: "serving",
      drain: null,
      deploy: null,
      busy: 4,
      capacity: 16,
      queued: 0,
      lanes: [
        {
          host: "dell-fsx3mn2",
          lane: "forge-ci",
          age_s: 5,
          busy: 4,
          starting: 0,
          max: 16,
          queued: 0,
          hold: null,
        },
      ],
      static_lanes: [
        {
          lane: "acme-static",
          org: "AcmeCorp",
          count: 4,
          online: 0,
          busy: 0,
          idle: 0,
          status: "unprovisioned",
          blocker: "missing_github_app",
          reason: "AcmeCorp has no dispatcher App",
          preferred_path: "dynamic_jit",
          install_url: installUrl,
          discovered_installation_id: null,
        },
        {
          lane: "twp",
          org: "TechWatchProject",
          count: 8,
          online: 6,
          busy: 2,
          idle: 4,
          status: "exemption_stale",
          blocker: "missing_github_app",
          reason: "App installed; ready to retire static exemption",
          preferred_path: "dynamic_jit",
          install_url: installUrl,
          discovered_installation_id: 193439247,
        },
      ],
      health_red_reasons: [],
    },
  ]);

  const { container } = render(<FleetPolicy {...policyProps(data)} />);
  const callout = container.querySelector('[data-testid="fleet-static-lanes-callout"]');
  expect(callout).not.toBeNull();
  expect(callout?.textContent).toContain("acme-static");
  expect(callout?.textContent).toContain("AcmeCorp has no dispatcher App");
  expect(callout?.textContent).toContain("twp");
  expect(callout?.textContent).toContain("Ready for dynamic JIT");
  expect(callout?.textContent).toContain("193439247");

  const links = [...(callout?.querySelectorAll("a") ?? [])].map((a) => ({
    href: a.getAttribute("href"),
    text: a.textContent,
  }));
  expect(links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ href: installUrl }),
      expect.objectContaining({
        href: "https://github.com/forge-ci/gh-runner/blob/main/docs/static-to-dynamic-graduation.md",
        text: "docs/static-to-dynamic-graduation.md",
      }),
    ]),
  );

  // Table shows STATIC chips in Capacity and static lane statuses in StateCell.
  const chips = container.querySelectorAll('[data-ops="static-lane-chip"]');
  expect(chips).toHaveLength(2);
  expect(chips[0]?.textContent).toContain("STATIC");
  expect(chips[0]?.textContent).toContain("Unprovisioned");
  expect(chips[0]?.getAttribute("title")).toContain("AcmeCorp has no dispatcher App");
  expect(chips[1]?.textContent).toContain("Ready for dynamic JIT");

  const stateStatic = container.querySelector('[data-telemetry="fleet-static-lanes"]');
  expect(stateStatic?.textContent).toContain("STATIC");
  expect(stateStatic?.textContent).toContain("Unprovisioned");
  expect(stateStatic?.textContent).toContain("Ready for dynamic JIT");

  cleanup();
  // Also verify FleetTable works standalone when static_lanes is only inside dispatcher_telemetry.
  const telemetryOnly = basePolicy([
    {
      host: "dell-jw22zc3",
      state: "serving",
      drain: null,
      deploy: null,
      busy: null,
      capacity: null,
      queued: null,
      lanes: [],
      static_lanes: [],
      dispatcher_telemetry: {
        observed_at: 1_796_600_000,
        static_lanes: [
          {
            lane: "hardware-lab",
            org: "HardwareOrg",
            count: 2,
            online: 2,
            busy: 1,
            idle: 1,
            status: "standing",
            blocker: "hardware_dedicated",
            reason: "Dedicated USB test rig",
          },
        ],
      },
      health_red_reasons: [],
    },
  ]);
  const { container: tableContainer } = render(<FleetTable data={telemetryOnly} />);
  expect(tableContainer.querySelectorAll('[data-ops="static-lane-chip"]')).toHaveLength(1);
  expect(tableContainer.textContent).toContain("Standing");
  expect(tableContainer.textContent).toContain("hardware-lab");
});
