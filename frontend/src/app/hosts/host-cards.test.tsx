// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import { parseHosts, type Sample } from "../../api";
import { hostStatuses } from "../fixtures/hosts";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { HostCards, HostTable } from "./host-cards";
import { hostStatus, hostTiles, TABLE_COLUMNS, tableCells, type HostView } from "./model";

afterEach(cleanup);

function views(): HostView[] {
  return parseHosts(hostStatuses()).map((status) => ({
    info: status.host,
    latest: status.latest ?? undefined,
    hardware: status.hardware,
    telemetry: {
      ...(status.btrfs_layers === undefined ? {} : { btrfs_layers: status.btrfs_layers }),
      ...(status.disk_janitor === undefined ? {} : { disk_janitor: status.disk_janitor }),
      ...(status.deploy_mode === undefined ? {} : { deploy_mode: status.deploy_mode }),
    },
  }));
}

test("a host is live for 20 seconds after its last sample, then silent", () => {
  const [live] = views();
  if (live?.latest === undefined) throw new Error("fixture has no live sample");
  expect(hostStatus(live.latest, live.latest.ts + 20)).toEqual({ kind: "live", text: "Live" });
  expect(hostStatus(live.latest, live.latest.ts + 21).kind).toBe("stale");
  expect(hostStatus(undefined, FIXTURE_NOW)).toEqual({ kind: "none", text: "No data yet" });
});

test("cards show status, hardware, tiles and the legacy telemetry sections", () => {
  const { container } = render(<HostCards hosts={views()} now={FIXTURE_NOW} />);
  const cards = [...container.querySelectorAll("article[data-ui=card]")];
  expect(cards).toHaveLength(3);
  const [live, silent, missing] = cards;

  expect(live?.querySelector("[data-status=live]")?.textContent).toBe("●Live");
  expect(live?.querySelectorAll("[data-ui=tile]")).toHaveLength(7);
  expect(live?.querySelector("[data-ui=hardware]")?.getAttribute("title")).toContain("nvme0n1");
  expect(
    [...(live?.querySelectorAll("[data-telemetry]") ?? [])].map((section) =>
      section.getAttribute("data-telemetry"),
    ),
  ).toEqual(["deploy-mode", "btrfs-layers", "disk-janitor"]);

  expect(silent?.querySelector("[data-status=stale]")?.textContent).toBe("▲Silent for 5m");
  expect(silent?.querySelector("[data-telemetry]")).toBeNull();

  expect(missing?.querySelector("[data-status=none]")?.textContent).toBe("○No data yet");
  expect(missing?.querySelector("[data-ui=hardware][data-missing]")).not.toBeNull();
  expect(missing?.querySelector("[data-ui=tiles]")?.textContent).toContain(
    "Waiting for the first sample",
  );
});

test("a refresh keeps each card node and updates its values", () => {
  const hosts = views();
  const { container, rerender } = render(<HostCards hosts={hosts} now={FIXTURE_NOW} />);
  const before = container.querySelector("article[data-ui=card]");
  rerender(<HostCards hosts={hosts} now={FIXTURE_NOW + 60} />);
  expect(container.querySelector("article[data-ui=card]")).toBe(before);
  expect(before?.querySelector("[data-ui=status]")?.textContent).toBe("▲Silent for 1m");
});

test("table rows list the latest values, and dashes for a host without samples", () => {
  const { container } = render(<HostTable hosts={views()} now={FIXTURE_NOW} />);
  expect(container.querySelector('[role="region"]')?.getAttribute("tabindex")).toBe("0");
  const rows = [...container.querySelectorAll("tbody tr")].map((row) =>
    [...row.children].map((cell) => cell.textContent),
  );
  expect(rows).toHaveLength(3);
  expect(TABLE_COLUMNS.slice(0, 5)).toEqual(["Host", "CPU", "Memory", "Write cache", "Load (1m)"]);
  expect(rows[0]?.slice(0, 5)).toEqual([
    "dell-fsx3mn2",
    "29%",
    "50.0 GiB / 128 GiB",
    "42% (10.5 GiB / 25.0 GiB)",
    "30.40",
  ]);
  expect(rows[1]?.[3]).toBe("—");
  expect(rows[1]?.at(-1)).toBe("5m ago");
  expect(rows[2]).toEqual(["Admin droplet", "—", "—", "—", "—", "—", "—", "—", "—", "—", "never"]);
});

test("Write cache tile and table cell format ratio, fixed bytes, legacy, and missing VM payloads", () => {
  const baseSample = views()[0]?.latest;
  if (baseSample === undefined) throw new Error("fixture has no live sample");
  const GIB = 2 ** 30;

  const makeWithVm = (vm: NonNullable<Sample["diagnostics"]>["vm"]): Sample => ({
    ...baseSample,
    mem_total_bytes: 128 * GIB,
    diagnostics: {
      counters: {},
      devices: new Map(),
      ...(vm === undefined ? {} : { vm }),
    },
  });

  // New payload in ratio mode
  const ratioSample = makeWithVm({
    dirty_bytes: 10 * GIB,
    writeback_bytes: Math.round(0.5 * GIB),
    write_cache_bytes: Math.round(10.5 * GIB),
    dirty_limit_bytes: 25 * GIB,
    write_cache_util_pct: 42,
    dirty_limit_ram_pct: 19.5,
    dirty_mode: "ratio",
    dirty_ratio: 20,
  });
  const ratioTiles = hostTiles(ratioSample);
  expect(ratioTiles[1]?.label).toBe("Memory");
  expect(ratioTiles[2]).toEqual({
    label: "Write cache",
    value: "42%",
    detail: "10.5 GiB / 25.0 GiB · 20% ratio (20% RAM)",
  });
  expect(tableCells(ratioSample, FIXTURE_NOW)[2]).toBe("42% (10.5 GiB / 25.0 GiB)");

  // New payload in fixed bytes mode
  const bytesSample = makeWithVm({
    write_cache_bytes: Math.round(0.3 * GIB),
    dirty_limit_bytes: 2 * GIB,
    write_cache_util_pct: 15,
    dirty_limit_ram_pct: 1.6,
    dirty_mode: "bytes",
    dirty_ratio: 0,
  });
  expect(hostTiles(bytesSample)[2]).toEqual({
    label: "Write cache",
    value: "15%",
    detail: "0.3 GiB / 2.0 GiB · fixed (1.6% RAM)",
  });

  // Legacy agent payload (only dirty_bytes + dirty_limit_bytes + dirty_limit_pct)
  const legacySample = makeWithVm({
    dirty_bytes: Math.round(2.4 * GIB),
    dirty_limit_bytes: 32 * GIB,
    dirty_limit_pct: 7.5,
  });
  expect(hostTiles(legacySample)[2]).toEqual({
    label: "Write cache",
    value: "7.5%",
    detail: "2.4 GiB / 32.0 GiB · 25% RAM",
  });
  expect(tableCells(legacySample, FIXTURE_NOW)[2]).toBe("7.5% (2.4 GiB / 32.0 GiB)");

  // Legacy agent payload without dirty_limit_bytes
  const minimalLegacy = makeWithVm({
    dirty_bytes: Math.round(2.4 * GIB),
    dirty_limit_pct: 7.5,
  });
  expect(hostTiles(minimalLegacy)[2]).toEqual({
    label: "Write cache",
    value: "7.5%",
    detail: "2.4 GiB",
  });
  expect(tableCells(minimalLegacy, FIXTURE_NOW)[2]).toBe("7.5%");

  // Missing VM diagnostics
  const missingVm = makeWithVm(undefined);
  expect(hostTiles(missingVm)[2]).toEqual({ label: "Write cache", value: "—" });
  expect(tableCells(missingVm, FIXTURE_NOW)[2]).toBe("—");
});
