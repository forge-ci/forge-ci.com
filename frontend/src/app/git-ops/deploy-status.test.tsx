// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import {
  DeployStatusLines,
  drainLabel,
  parseDeployStatus,
  parseDeployVerdict,
  rolloutBadge,
  shortClosure,
} from "./deploy-status";

afterEach(cleanup);

const TARGET = `/nix/store/${"a".repeat(32)}-nixos-system-dell-fsx3mn2-26.05`;
const OLD = `/nix/store/${"b".repeat(32)}-nixos-system-dell-fsx3mn2-26.05`;

it("shows a stale done as not converged with both closures", () => {
  const status = parseDeployStatus({
    observed_at: 1_796_500_000,
    active_jobs: 2,
    drain: { present: false },
    phase: "done",
    deploy_id: "dm-1796465977",
    target_system: TARGET,
    current_system: OLD,
    converged: false,
  });
  expect(status).toBeDefined();
  if (status === undefined) return;
  render(
    <DeployStatusLines
      status={status}
      verdict={parseDeployVerdict({
        kind: "not_converged",
        summary: "done but not converged: current system differs (dm-1796465977)",
      })}
      queued={5}
    />,
  );
  expect(screen.getByText(/done but not converged/).getAttribute("data-verdict")).toBe(
    "not_converged",
  );
  expect(screen.getByText("Target aaaaaaaa · running bbbbbbbb · converged NO")).toBeTruthy();
  expect(screen.getByText("Jobs · 2 active · 5 queued")).toBeTruthy();
});

it("names the blocker, the drain owner and the lock without intent", () => {
  const status = parseDeployStatus({
    observed_at: 1_796_500_000,
    active_jobs: 0,
    drain: { present: true, owner: "deploy-mode", seconds_left: 600, expired: false },
    phase: "waiting_capacity",
    deploy_id: "dm-1",
    blocked_by: "peer dell-jw22zc3: janitor prune",
    deadline: 1_796_500_900,
    intent_present: false,
    lock: { state: "switching", autonomous: false },
  });
  if (status === undefined) throw new Error("fixture did not parse");
  render(<DeployStatusLines status={status} verdict={undefined} queued={null} />);
  expect(screen.getByText(/Blocked by · peer dell-jw22zc3: janitor prune/)).toBeTruthy();
  expect(screen.getByText("Drain file · deploy-mode, 10 min left")).toBeTruthy();
  expect(screen.getByText("Lock · switching · intent absent")).toBeTruthy();
  expect(screen.getByText("Jobs · 0 active · unknown queued")).toBeTruthy();
});

it("formats closures and drains defensively", () => {
  expect(shortClosure(null)).toBe("unknown");
  expect(
    drainLabel({
      present: false,
      owner: null,
      rollout_id: null,
      expires_at: null,
      seconds_left: null,
      expired: null,
    }),
  ).toBe("none");
  expect(
    drainLabel({
      present: true,
      owner: null,
      rollout_id: null,
      expires_at: null,
      seconds_left: null,
      expired: null,
    }),
  ).toBe("unknown owner, no deadline");
  expect(parseDeployStatus({ phase: "done" })).toBeUndefined();
});

it("warns when the deploy controller status is stale (> 10 min) and labels drain backlog", () => {
  const status = parseDeployStatus({
    observed_at: 1_796_500_000,
    active_jobs: 1,
    drain: { present: true, owner: "forge-deploy-mode", seconds_left: 1200, expired: false },
    phase: "draining",
    deploy_id: "dm-752",
    status_updated_at: 1_796_499_300,
  });
  expect(status).toBeDefined();
  if (status === undefined) return;
  render(<DeployStatusLines status={status} verdict={undefined} queued={4} />);
  expect(screen.getByTestId("deploy-controller-stale").textContent).toContain(
    "Controller stale (11m)",
  );
  expect(screen.getByText("Jobs · 1 active · 4 queued (drain backlog)")).toBeTruthy();
});

it("omits stale warning when controller updated within 10 min and omits backlog when queued is 0", () => {
  const status = parseDeployStatus({
    observed_at: 1_796_500_000,
    active_jobs: 1,
    drain: { present: true, owner: "forge-deploy-mode", seconds_left: 1200, expired: false },
    phase: "draining",
    deploy_id: "dm-752",
    status_updated_at: 1_796_499_400,
  });
  expect(status).toBeDefined();
  if (status === undefined) return;
  render(<DeployStatusLines status={status} verdict={undefined} queued={0} />);
  expect(screen.queryByTestId("deploy-controller-stale")).toBeNull();
  expect(screen.getByText("Jobs · 1 active · 0 queued")).toBeTruthy();
});

it("badges a drain with its blockers and how long it has held the host", () => {
  const status = parseDeployStatus({
    observed_at: 1_796_500_000,
    active_jobs: 1,
    drain: { present: true, owner: "rollout:me@box", seconds_left: 600, expired: false },
    phase: "draining",
    deploy_id: "r1-2",
    started_at: 1_796_500_000 - 74 * 60 - 5,
    blocked_by: "zccache Cache Cleanup",
  });
  if (status === undefined) throw new Error("fixture did not parse");
  expect(rolloutBadge(status)).toBe("Draining · 1 job · 74 min");
  render(
    <DeployStatusLines
      status={status}
      verdict={parseDeployVerdict({
        kind: "in_progress",
        summary: "draining: waiting on 1 job (zccache Cache Cleanup, 74 min) (r1-2)",
      })}
      queued={2}
    />,
  );
  expect(screen.getByTestId("deploy-rollout-badge").textContent).toBe("Draining · 1 job · 74 min");
  expect(screen.getByText(/waiting on 1 job \(zccache Cache Cleanup, 74 min\)/)).toBeTruthy();
});

it("badges the post-switch checks and no badge for a settled deploy", () => {
  const base = { observed_at: 1_796_500_000, active_jobs: 0, drain: { present: false } };
  const verifying = parseDeployStatus({
    ...base,
    phase: "verifying",
    started_at: 1_796_500_000 - 180,
  });
  const done = parseDeployStatus({ ...base, phase: "done" });
  if (verifying === undefined || done === undefined) throw new Error("fixture did not parse");
  expect(rolloutBadge(verifying)).toBe("Post-switch checks · 3 min");
  expect(rolloutBadge(done)).toBeNull();
});
