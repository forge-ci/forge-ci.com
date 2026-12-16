// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { BTRFS_RAW, DEPLOY_MODE_RAW, JANITOR_RAW } from "./app/fixtures/telemetry";

import { parseHosts, parseSample } from "./api";
import {
  isActiveDeployMode,
  parseBtrfsLayers,
  parseDeployMode,
  parseDiskJanitor,
  parseDispatcherTelemetry,
} from "./host-telemetry";

const BASE_SAMPLE = {
  ts: 1_700_000_100,
  cpu_pct: 12.5,
  cpu_count: 32,
  load1: 4.0,
  load5: 3.5,
  load15: 3.0,
  mem_total_bytes: 128 * 1024 ** 3,
  mem_used_bytes: 32 * 1024 ** 3,
  swap_total_bytes: 0,
  swap_used_bytes: 0,
  net_rx_bps: 1000,
  net_tx_bps: 500,
  disk_read_bps: 2000,
  disk_write_bps: 1500,
  uptime_s: 86400,
};

describe("host telemetry parsing", () => {
  it("parses optional btrfs_layers, disk_janitor, and deploy_mode on Sample and HostStatus", () => {
    const sample = parseSample({
      ...BASE_SAMPLE,
      btrfs_layers: BTRFS_RAW,
      disk_janitor: JANITOR_RAW,
      deploy_mode: DEPLOY_MODE_RAW,
    });
    expect(sample.btrfs_layers?.filesystem.path).toBe("/var/lib/forge-build");
    expect(sample.btrfs_layers?.layers["delta_uppers"]?.exclusive_bytes).toBe(9 * 1024 ** 3);
    expect(sample.disk_janitor?.overall_state).toBe("warn");
    expect(sample.disk_janitor?.total_reclaimed_bytes).toBe(2_048);
    expect(sample.deploy_mode?.phase).toBe("draining");
    expect(sample.deploy_mode?.deploy_id).toBe("dm-20261202-01");
    expect(sample.deploy_mode !== undefined && isActiveDeployMode(sample.deploy_mode)).toBe(true);

    const hosts = parseHosts([
      {
        host: { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "home" },
        online: true,
        last_seen: 1_700_000_100,
        latest: BASE_SAMPLE,
        btrfs_layers: BTRFS_RAW,
        disk_janitor: JANITOR_RAW,
        deploy_mode: DEPLOY_MODE_RAW,
      },
    ]);
    expect(hosts[0]?.btrfs_layers?.summary.free_bytes).toBe(650 * 1024 ** 3);
    expect(hosts[0]?.disk_janitor?.mounts[0]?.used_pct).toBe(76.5);
    expect(hosts[0]?.deploy_mode?.clear_probes).toBe(1);
    expect(hosts[0]?.latest?.btrfs_layers).toBeUndefined();
  });

  it("omits optional telemetry cleanly when absent or malformed (older agents)", () => {
    const sample = parseSample(BASE_SAMPLE);
    expect(sample.btrfs_layers).toBeUndefined();
    expect(sample.disk_janitor).toBeUndefined();
    expect(sample.deploy_mode).toBeUndefined();

    expect(parseBtrfsLayers(null)).toBeUndefined();
    expect(parseBtrfsLayers({ observed_at: 10 })).toBeUndefined();
    expect(parseDiskJanitor({ observed_at: 10, overall_state: "bogus" })).toBeUndefined();
    expect(parseDeployMode({ phase: "bogus", updated_at: 10 })).toBeUndefined();
    expect(parseDispatcherTelemetry(null)).toBeUndefined();
    expect(parseDispatcherTelemetry({ observed_at: 0 })).toBeUndefined();
  });

  it("parses dispatcher_telemetry on Sample and HostStatus", () => {
    const raw = {
      observed_at: 1_700_000_095,
      gh_runner_revision: "abcdef1234567890",
      policy_hash: "sha256:11111111",
      knob_hash: "sha256:22222222",
      holds: [
        {
          lane: "forge-ci",
          kind: "memory",
          reason: "memory pressure",
          started_at: 1_700_000_000,
          deadline: 1_700_000_300,
        },
      ],
      host_hold_reason: "janitor emergency",
      lane_hold_reasons: { "forge-ci": "memory pressure" },
      materialize: [
        {
          base: "rust/gen-42",
          state: "running",
          started_at: 1_700_000_050,
          elapsed_s: 45,
          timeout_s: 600,
          attempts: 2,
          last_error: "",
        },
      ],
      live_drift: {
        counts: { not_applied: 2, unmanaged: 1, pending_reboot: 0 },
        enforce: true,
        timestamp: 1_700_000_090,
        elapsed_s: 0.4,
      },
      project_quotas: {
        timestamp: 1_700_000_080,
        fs_type: "xfs",
        projects: {
          containers: { id: 1001, used_bytes: 120 * 1024 ** 3, limit_bytes: 400 * 1024 ** 3 },
          caches: { id: 1002, used_bytes: 50 * 1024 ** 3, limit_bytes: null },
        },
      },
      static_lanes: [
        {
          lane: "twp",
          org: "TechWatchProject",
          count: 8,
          online: 6,
          busy: 2,
          idle: 4,
          status: "exemption_stale",
          blocker: "missing_github_app",
          reason: "App installed",
          preferred_path: "dynamic_jit",
          install_url: "https://github.com/apps/forge-quick-runners/installations/new",
          discovered_installation_id: 193439247,
        },
        {
          lane: "unsafe",
          status: "unprovisioned",
          install_url: "javascript:alert(1)",
        },
      ],
    };
    const sample = parseSample({ ...BASE_SAMPLE, dispatcher_telemetry: raw });
    expect(sample.dispatcher_telemetry?.gh_runner_revision).toBe("abcdef1234567890");
    expect(sample.dispatcher_telemetry?.holds).toHaveLength(1);
    expect(sample.dispatcher_telemetry?.materialize[0]?.state).toBe("running");
    expect(sample.dispatcher_telemetry?.live_drift?.counts.not_applied).toBe(2);
    expect(sample.dispatcher_telemetry?.project_quotas?.projects["containers"]?.id).toBe(1001);
    expect(sample.dispatcher_telemetry?.static_lanes).toHaveLength(2);
    expect(sample.dispatcher_telemetry?.static_lanes[0]?.status).toBe("exemption_stale");
    expect(sample.dispatcher_telemetry?.static_lanes[0]?.discovered_installation_id).toBe(
      193439247,
    );
    expect(sample.dispatcher_telemetry?.static_lanes[1]?.install_url).toBeNull();

    const hosts = parseHosts([
      {
        host: { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "home" },
        online: true,
        last_seen: 1_700_000_100,
        latest: BASE_SAMPLE,
        dispatcher_telemetry: raw,
      },
    ]);
    expect(hosts[0]?.dispatcher_telemetry?.host_hold_reason).toBe("janitor emergency");
    expect(hosts[0]?.dispatcher_telemetry?.project_quotas?.fs_type).toBe("xfs");
  });
});
