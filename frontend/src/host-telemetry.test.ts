// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { parseHosts, parseSample } from "./api";
import {
  isActiveDeployMode,
  parseBtrfsLayers,
  parseDeployMode,
  parseDiskJanitor,
  renderBtrfsLayersSection,
  renderDeployModeInline,
  renderDeployModeSection,
  renderDiskJanitorSection,
  renderHostTelemetry,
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

const BTRFS_RAW = {
  observed_at: 1_700_000_090,
  filesystem: {
    path: "/var/lib/forge-build",
    total_bytes: 1_000 * 1024 ** 3,
    used_bytes: 350 * 1024 ** 3,
    free_bytes: 650 * 1024 ** 3,
  },
  layers: {
    delta_uppers: {
      source: "btrfs",
      total_bytes: 12 * 1024 ** 3,
      exclusive_bytes: 9 * 1024 ** 3,
      shared_bytes: 3 * 1024 ** 3,
    },
    seed_snapshots: {
      source: "qgroup",
      total_bytes: 24 * 1024 ** 3,
      exclusive_bytes: 4 * 1024 ** 3,
      shared_bytes: 20 * 1024 ** 3,
    },
  },
  summary: {
    total_bytes: 36 * 1024 ** 3,
    exclusive_bytes: 13 * 1024 ** 3,
    shared_bytes: 23 * 1024 ** 3,
    free_bytes: 650 * 1024 ** 3,
    cache_budget_bytes: 800 * 1024 ** 3,
    over_budget: false,
  },
};

const JANITOR_RAW = {
  observed_at: 1_700_000_095,
  overall_state: "warn",
  dry_run: false,
  mounts: [
    {
      path: "/",
      tier: "ssd",
      fs_type: "btrfs",
      present: true,
      state: "warn",
      total_gib: 930.0,
      used_gib: 711.5,
      avail_gib: 218.5,
      used_pct: 76.5,
      target_pct: 70.0,
      btrfs_unallocated_gib: 45.0,
      btrfs_unallocated_pct: 4.8,
      error: null,
    },
  ],
  gates_squota: {
    path: "/var/lib/soldr-dist/state/gates",
    present: true,
    state: "ok",
    source: "squota",
    used_gib: 30.0,
    limit_gib: 96.0,
    used_pct: 31.3,
    budget_pct: 60.0,
  },
  last_reclaim_bytes: { docker_builder: 2_048 },
  total_reclaimed_bytes: 2_048,
  actions_count: 2,
  skipped_locked: 1,
  warnings: ["mount / (ssd) at 76.5% [warn]"],
  errors: [],
};

const DEPLOY_MODE_RAW = {
  phase: "draining",
  updated_at: 1_700_000_098,
  deploy_id: "dm-20261202-01",
  ref: "abcdef1234567",
  redeploy_mode: "auto",
  cold_reset_components: [],
  needs_reboot: false,
  held_external_drain: false,
  clear_probes: 1,
  switch_attempts: 0,
  rollback_attempts: 0,
  reason: "waiting for 1 active job",
  last_error: null,
  started_at: 1_700_000_040,
  completed_at: null,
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
  });
});

describe("host telemetry rendering", () => {
  const now = 1_700_000_100;

  it("returns no DOM sections when older agents omit all telemetry fields", () => {
    expect(renderHostTelemetry({}, now)).toEqual([]);
    expect(renderBtrfsLayersSection(undefined, now)).toBeNull();
    expect(renderDiskJanitorSection(undefined, now)).toBeNull();
    expect(renderDeployModeSection(undefined, now)).toBeNull();
    expect(renderDeployModeInline(undefined)).toBeNull();
  });

  it("renders Btrfs layer accounting summary, over-budget badge, and per-layer bars", () => {
    const parsed = parseBtrfsLayers({
      ...BTRFS_RAW,
      summary: { ...BTRFS_RAW.summary, over_budget: true },
    });
    const section = renderBtrfsLayersSection(parsed, now);
    expect(section).not.toBeNull();
    if (section === null) return;

    expect(section.textContent).toContain("Btrfs layers");
    expect(section.textContent).toContain("/var/lib/forge-build");
    expect(section.textContent).toContain("Over budget");
    expect(section.textContent).toContain("13.0 GiB");
    expect(section.textContent).toContain("23.0 GiB");
    expect(section.textContent).toContain("650 GiB");
    expect(section.textContent).toContain("800 GiB");
    expect(section.textContent).toContain("seed snapshots");
    expect(section.textContent).toContain("delta uppers");
    expect(section.textContent).toContain("qgroup");

    const rows = section.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(2);
    // Larger layer (seed_snapshots, 24 GiB) sorted before delta_uppers (12 GiB)
    expect(rows[0]?.textContent).toContain("seed snapshots");
    expect(section.querySelectorAll(".btrfs-bar-exclusive")).toHaveLength(2);
    expect(section.querySelectorAll(".btrfs-bar-shared")).toHaveLength(2);
  });

  it("renders Disk janitor state badge, reclaimed bytes, mounts, squota, warnings, and errors", () => {
    const parsed = parseDiskJanitor({
      ...JANITOR_RAW,
      overall_state: "emergency",
      dry_run: true,
      errors: ["btrfs balance failed on /var/lib/forge-build"],
    });
    const section = renderDiskJanitorSection(parsed, now);
    expect(section).not.toBeNull();
    if (section === null) return;

    expect(section.textContent).toContain("Disk janitor");
    expect(section.textContent).toContain("Emergency");
    expect(section.textContent).toContain("Dry run");
    expect(section.textContent).toContain("2.0 KiB");
    expect(section.textContent).toContain("docker builder: 2.0 KiB");
    expect(section.textContent).toContain("1 locked skipped");
    expect(section.textContent).toContain("77% used");
    expect(section.textContent).toContain("/var/lib/soldr-dist/state/gates");
    expect(section.textContent).toContain("mount / (ssd) at 76.5% [warn]");
    expect(section.textContent).toContain("btrfs balance failed on /var/lib/forge-build");
    expect(section.querySelector(".telemetry-alert-error")).not.toBeNull();
    expect(section.querySelector(".telemetry-alert-warn")).not.toBeNull();
  });

  it("renders Deploy mode phase badge, metadata, cold reset, reason, and last_error", () => {
    const parsed = parseDeployMode({
      ...DEPLOY_MODE_RAW,
      phase: "rolled_back",
      redeploy_mode: "cold",
      cold_reset_components: ["cargo_cache", "btrfs_seeds"],
      needs_reboot: true,
      held_external_drain: true,
      switch_attempts: 1,
      rollback_attempts: 1,
      last_error: "health check failed after switch",
    });
    const section = renderDeployModeSection(parsed, now);
    expect(section).not.toBeNull();
    if (section === null) return;

    expect(section.textContent).toContain("Deploy mode");
    expect(section.textContent).toContain("Rolled back");
    expect(section.textContent).toContain("abcdef1234567");
    expect(section.textContent).toContain("dm-20261202-01");
    expect(section.textContent).toContain("cold");
    expect(section.textContent).toContain("cargo_cache, btrfs_seeds");
    expect(section.textContent).toContain("Reboot required");
    expect(section.textContent).toContain("External drain held");
    expect(section.textContent).toContain("Clear probes");
    expect(section.textContent).toContain("waiting for 1 active job");
    expect(section.textContent).toContain("health check failed after switch");
    expect(section.querySelector(".telemetry-pill-error")).not.toBeNull();
  });

  it("assembles all present sections in order via renderHostTelemetry", () => {
    const btrfs = parseBtrfsLayers(BTRFS_RAW);
    const janitor = parseDiskJanitor(JANITOR_RAW);
    const deploy = parseDeployMode(DEPLOY_MODE_RAW);
    const sections = renderHostTelemetry(
      {
        ...(btrfs === undefined ? {} : { btrfs_layers: btrfs }),
        ...(janitor === undefined ? {} : { disk_janitor: janitor }),
        ...(deploy === undefined ? {} : { deploy_mode: deploy }),
      },
      now,
    );
    expect(sections.map((s) => s.dataset["telemetry"])).toEqual([
      "deploy-mode",
      "btrfs-layers",
      "disk-janitor",
    ]);
  });
});
