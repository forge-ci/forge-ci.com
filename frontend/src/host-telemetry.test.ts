// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { BTRFS_RAW, DEPLOY_MODE_RAW, JANITOR_RAW } from "./app/fixtures/telemetry";

import { parseHosts, parseSample } from "./api";
import {
  isActiveDeployMode,
  parseBtrfsLayers,
  parseDeployMode,
  parseDiskJanitor,
  renderDeployModePill,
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
  it("builds the legacy deploy pill with an icon, a label and an optional prefix", () => {
    const status = parseDeployMode(DEPLOY_MODE_RAW);
    if (status === undefined) throw new Error("unparsed");
    const pill = renderDeployModePill(status, "Deploy");
    expect(pill.className).toBe("status telemetry-pill telemetry-pill-active");
    expect(pill.querySelector(".status-icon")?.textContent).toBe("◐");
    expect(pill.textContent).toBe("◐Deploy · Draining");
  });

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
