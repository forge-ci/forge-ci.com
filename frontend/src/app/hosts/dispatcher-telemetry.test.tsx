// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { parseDispatcherTelemetry } from "../../host-telemetry";
import { DispatcherTelemetrySection } from "./dispatcher-telemetry";

afterEach(cleanup);

it("renders holds, materialize progress/alerts, live drift, versions, and XFS project quotas", () => {
  const now = 1_700_000_100;
  const telemetry = parseDispatcherTelemetry({
    observed_at: now - 5,
    gh_runner_revision: "abcdef1234567890",
    policy_hash: "sha256:1111222233334444",
    knob_hash: "sha256:aaaabbbbccccdddd",
    holds: [
      {
        lane: "forge-ci",
        kind: "memory",
        reason: "memory pressure > 90%",
        started_at: now - 60,
        deadline: now + 180,
      },
    ],
    host_hold_reason: "janitor emergency",
    lane_hold_reasons: { "forge-ci": "memory pressure > 90%" },
    materialize: [
      {
        base: "rust/gen-42",
        state: "running",
        started_at: now - 45,
        elapsed_s: 45,
        timeout_s: 600,
        attempts: 2,
        last_error: "",
      },
      {
        base: "python/gen-9",
        state: "failed",
        started_at: now - 300,
        elapsed_s: 600,
        timeout_s: 600,
        attempts: 3,
        last_error: "materialize-base timed out",
      },
    ],
    live_drift: {
      counts: { not_applied: 2, unmanaged: 1, pending_reboot: 1 },
      enforce: true,
      timestamp: now - 10,
      elapsed_s: 0.42,
    },
    project_quotas: {
      timestamp: now - 30,
      fs_type: "xfs",
      projects: {
        containers: { id: 1001, used_bytes: 120 * 1024 ** 3, limit_bytes: 400 * 1024 ** 3 },
        caches: { id: 1002, used_bytes: 50 * 1024 ** 3, limit_bytes: null },
      },
    },
  });
  expect(telemetry).toBeDefined();
  if (telemetry === undefined) return;

  render(<DispatcherTelemetrySection telemetry={telemetry} now={now} />);
  expect(screen.getByText("abcdef123456")).toBeTruthy();
  expect(screen.getByTestId("dispatcher-holds").textContent).toContain("janitor emergency");
  expect(screen.getByTestId("dispatcher-holds").textContent).toContain("forge-ci");
  expect(screen.getByTestId("dispatcher-materialize").textContent).toContain("rust/gen-42");
  expect(screen.getByTestId("dispatcher-materialize").textContent).toContain(
    "materialize-base timed out",
  );
  expect(screen.getByTestId("dispatcher-live-drift").textContent).toContain("2 not applied");
  expect(screen.getByTestId("dispatcher-live-drift").textContent).toContain("1 unmanaged");
  expect(screen.getByTestId("dispatcher-live-drift").textContent).toContain("1 pending reboot");
  expect(screen.getByTestId("dispatcher-project-quotas").textContent).toContain("containers");
  expect(screen.getByTestId("dispatcher-project-quotas").textContent).toContain("120");
  expect(screen.getByTestId("dispatcher-project-quotas").textContent).toContain("caches");
});
