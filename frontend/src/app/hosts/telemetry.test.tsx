// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { parseBtrfsLayers, parseDeployMode, parseDiskJanitor } from "../../host-telemetry";
import { BTRFS_RAW, DEPLOY_MODE_RAW, JANITOR_RAW } from "../fixtures/telemetry";
import { BtrfsLayersSection } from "./btrfs-layers";
import { DiskJanitorSection } from "./disk-janitor";
import { DeployModeInline, DeployModeSection, HostTelemetry } from "./telemetry";

afterEach(cleanup);

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("fixture did not parse");
  return value;
}

describe("host telemetry rendering", () => {
  const now = 1_700_000_100;

  it("renders no sections when older agents omit all telemetry fields", () => {
    const { container } = render(<HostTelemetry telemetry={{}} now={now} />);
    expect(container.childElementCount).toBe(0);
  });

  it("renders Btrfs layer accounting summary, over-budget badge, and per-layer bars", () => {
    const parsed = must(
      parseBtrfsLayers({ ...BTRFS_RAW, summary: { ...BTRFS_RAW.summary, over_budget: true } }),
    );
    const section = render(<BtrfsLayersSection accounting={parsed} now={now} />).container;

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
    expect(section.querySelectorAll('[data-segment="exclusive"]')).toHaveLength(2);
    expect(section.querySelectorAll('[data-segment="shared"]')).toHaveLength(2);
  });

  it("renders Disk janitor state badge, reclaimed bytes, mounts, squota, warnings, and errors", () => {
    const parsed = must(
      parseDiskJanitor({
        ...JANITOR_RAW,
        overall_state: "emergency",
        dry_run: true,
        errors: ["btrfs balance failed on /var/lib/forge-build"],
      }),
    );
    const section = render(<DiskJanitorSection janitor={parsed} now={now} />).container;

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
    expect(section.querySelector('[data-alert="error"]')).not.toBeNull();
    expect(section.querySelector('[data-alert="warn"]')).not.toBeNull();
  });

  it("renders Deploy mode phase badge, metadata, cold reset, reason, and last_error", () => {
    const parsed = must(
      parseDeployMode({
        ...DEPLOY_MODE_RAW,
        phase: "rolled_back",
        redeploy_mode: "cold",
        cold_reset_components: ["cargo_cache", "btrfs_seeds"],
        needs_reboot: true,
        held_external_drain: true,
        switch_attempts: 1,
        rollback_attempts: 1,
        last_error: "health check failed after switch",
      }),
    );
    const section = render(<DeployModeSection status={parsed} now={now} />).container;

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
    expect(section.querySelector('[data-pill="error"]')).not.toBeNull();
  });

  it("renders the compact Fleet block with a prefixed pill, reason and error", () => {
    const parsed = must(parseDeployMode({ ...DEPLOY_MODE_RAW, last_error: "switch timed out" }));
    const block = render(<DeployModeInline status={parsed} />).container;
    expect(block.querySelector("[data-pill]")?.textContent).toBe("◐Deploy mode · Draining");
    expect(block.textContent).toContain("Reason · waiting for 1 active job");
    expect(block.textContent).toContain("Error · switch timed out");
  });

  it("shows all present sections in order", () => {
    const { container } = render(
      <HostTelemetry
        telemetry={{
          btrfs_layers: must(parseBtrfsLayers(BTRFS_RAW)),
          disk_janitor: must(parseDiskJanitor(JANITOR_RAW)),
          deploy_mode: must(parseDeployMode(DEPLOY_MODE_RAW)),
        }}
        now={now}
      />,
    );
    expect(
      [...container.querySelectorAll("[data-telemetry]")].map((section) =>
        section.getAttribute("data-telemetry"),
      ),
    ).toEqual(["deploy-mode", "btrfs-layers", "disk-janitor"]);
  });
});
