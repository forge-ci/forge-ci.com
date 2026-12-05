// Mock Fleet policy payload shared by unit tests and Playwright screenshots.
import type { components } from "../../generated/api-types";
import { FIXTURE_NOW } from "./git-ops";

export type FleetPolicyFixture = components["schemas"]["FleetPolicy"];

/** Four hosts: serving with lanes, operator drain, autonomous deploy mode, and offline. */
export function fleetPolicy(now: number = FIXTURE_NOW): FleetPolicyFixture {
  const lane = { age_s: 9, starting: 0, queued: 0, hold: null };
  return {
    always_drain_before_update: true,
    update_deadline_minutes: 90,
    max_request_deadline_minutes: 360,
    signal_policy_hash: "sha256:4f1c2ab9",
    hosts: [
      {
        host: "dell-fsx3mn2",
        state: "serving",
        busy: 19,
        capacity: 24,
        queued: 3,
        lanes: [
          {
            ...lane,
            host: "dell-fsx3mn2",
            lane: "forge-ci",
            busy: 14,
            starting: 2,
            max: 24,
            queued: 2,
          },
          { ...lane, host: "dell-fsx3mn2", lane: "talos-hq", busy: 5, max: 12, queued: 1 },
        ],
        drain: null,
        deploy: null,
        deploy_mode: null,
      },
      {
        host: "dell-jw22zc3",
        state: "draining",
        busy: 1,
        capacity: 24,
        queued: 2,
        lanes: [],
        drain: { owner: "operator", reason: "kernel update", expires_at: now + 3600 },
        deploy: { owner: "operator", step: "draining", ref: "abc1234" },
        deploy_mode: null,
      },
      {
        host: "dell-9k2lmn4",
        state: "deploying",
        busy: 0,
        capacity: 24,
        queued: 0,
        lanes: [],
        drain: { owner: "forge-deploy-mode", reason: "waiting for 1 active job", expires_at: null },
        deploy: { owner: "forge-deploy-mode", step: "draining", ref: "abcdef1234567" },
        deploy_mode: {
          phase: "draining",
          updated_at: now - 20,
          deploy_id: "dm-20270115-01",
          ref: "abcdef1234567",
          redeploy_mode: "warm",
          cold_reset_components: [],
          needs_reboot: true,
          held_external_drain: false,
          clear_probes: 1,
          switch_attempts: 0,
          rollback_attempts: 0,
          reason: "waiting for 1 active job",
          last_error: null,
          started_at: now - 80,
          completed_at: null,
        },
        deploy_status: {
          observed_at: now - 5,
          active_jobs: 1,
          phase: "draining",
          deploy_id: "dm-20270115-01",
          intent_present: true,
          target_system: `/nix/store/${"a".repeat(32)}-nixos-system-dell-9k2lmn4-26.05`,
          current_system: `/nix/store/${"b".repeat(32)}-nixos-system-dell-9k2lmn4-26.05`,
          converged: false,
          drain: { present: true, owner: "forge-deploy-mode", seconds_left: 5_340, expired: false },
          lock: { state: "draining", autonomous: true },
        },
        deploy_verdict: { kind: "in_progress", summary: "draining (dm-20270115-01)" },
      },
      {
        host: "dell-offline1",
        state: "offline",
        busy: null,
        capacity: null,
        queued: null,
        lanes: [],
        drain: null,
        deploy: null,
        deploy_mode: null,
      },
    ],
  };
}
