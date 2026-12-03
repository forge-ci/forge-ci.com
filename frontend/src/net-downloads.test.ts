import { describe, expect, it } from "vitest";

import {
  METRIC_FIELDS,
  parseSample,
  type HostInfo,
  type NetworkResource,
  type Sample,
} from "./api";
import { cacheShareText, summarizeDownloadsAt, summarizeNetworkDownloads } from "./net-downloads";

const HOSTS: readonly HostInfo[] = [
  { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "on-prem" },
  { id: "dell-fsx3mn2", label: "dell-fsx3mn2", role: "runner", location: "on-prem" },
  { id: "admin-droplet", label: "Admin droplet", role: "admin", location: "nyc1" },
];

function makeSample(ts: number, netResources?: readonly NetworkResource[]): Sample {
  return {
    ts,
    cpu_pct: 0,
    cpu_count: 0,
    load1: 0,
    load5: 0,
    load15: 0,
    mem_total_bytes: 0,
    mem_used_bytes: 0,
    swap_total_bytes: 0,
    swap_used_bytes: 0,
    net_rx_bps: 0,
    net_tx_bps: 0,
    disk_read_bps: 0,
    disk_write_bps: 0,
    uptime_s: 0,
    ...(netResources === undefined
      ? {}
      : {
          diagnostics: {
            counters: {},
            devices: new Map(),
            netResources,
          },
        }),
  };
}

describe("network download aggregation", () => {
  it("parses net_resources from wire samples and ignores malformed items", () => {
    const raw = {
      ...Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1])),
      ts: 1000,
      diagnostics: {
        devices: {},
        net_resources: [
          {
            resource: "crates.io",
            rx_bps: 12_000_000,
            cached_bps: 3_000_000,
            requests: 9,
            source: "url-cache",
          },
          { resource: "", rx_bps: 500 },
          { resource: "bad", rx_bps: -1 },
        ],
      },
    };
    const parsed = parseSample(raw);
    expect(parsed.diagnostics?.netResources).toEqual([
      {
        resource: "crates.io",
        rxBps: 12_000_000,
        cachedBps: 3_000_000,
        requests: 9,
        source: "url-cache",
      },
    ]);
  });

  it("aggregates live downloads across hosts and ranks WAN downloads before cache-only hits", () => {
    const now = 1000;
    const samples = new Map<string, Sample[]>([
      [
        "dell-jw22zc3",
        [
          makeSample(now - 5, [
            { resource: "crates.io", rxBps: 10_000_000, cachedBps: 0, source: "url-cache" },
            { resource: "pypi.org", rxBps: 0, cachedBps: 25_000_000, source: "url-cache" },
          ]),
        ],
      ],
      [
        "dell-fsx3mn2",
        [
          makeSample(now - 4, [
            { resource: "crates.io", rxBps: 8_000_000, cachedBps: 2_000_000, source: "url-cache" },
            {
              resource: "archive.ubuntu.com",
              rxBps: 12_000_000,
              cachedBps: 0,
              source: "apt-cache",
            },
            {
              resource: "static.rust-lang.org",
              rxBps: 4_000_000,
              cachedBps: 0,
              source: "url-cache",
            },
          ]),
        ],
      ],
    ]);

    const summary = summarizeNetworkDownloads(HOSTS, samples, now, 900);
    expect(summary.hasTelemetry).toBe(true);
    expect(summary.hoverMode).toBe("live");
    expect(summary.hoverItems.map((item) => item.resource)).toEqual([
      "crates.io",
      "archive.ubuntu.com",
      "static.rust-lang.org",
      "pypi.org",
    ]);
    expect(summary.hoverItems[0]?.rxBps).toBe(18_000_000);
    expect(summary.hoverItems[0]?.hosts.map((h) => h.hostId)).toEqual([
      "dell-jw22zc3",
      "dell-fsx3mn2",
    ]);

    const fsxOnly = summarizeNetworkDownloads(HOSTS, samples, now, 900, "dell-fsx3mn2");
    expect(fsxOnly.hoverMode).toBe("live");
    expect(fsxOnly.hoverItems.map((item) => item.resource)).toEqual([
      "archive.ubuntu.com",
      "crates.io",
      "static.rust-lang.org",
    ]);
    expect(fsxOnly.hoverItems[0]?.hosts[0]?.colorVar).toBe("--series-2");
  });

  it("falls back to window spikes when live traffic is quiet and distinguishes unavailable telemetry", () => {
    const now = 1000;
    const legacy = new Map<string, Sample[]>([["dell-jw22zc3", [makeSample(now - 2)]]]);
    expect(summarizeNetworkDownloads(HOSTS, legacy, now, 900).hoverMode).toBe("unavailable");

    const quietNow = new Map<string, Sample[]>([
      [
        "dell-jw22zc3",
        [
          makeSample(now - 120, [
            { resource: "github.com/releases", rxBps: 20_000_000, cachedBps: 0 },
          ]),
          makeSample(now - 5, []),
        ],
      ],
    ]);
    const summary = summarizeNetworkDownloads(HOSTS, quietNow, now, 900);
    expect(summary.hoverMode).toBe("window");
    expect(summary.hoverItems[0]?.resource).toBe("github.com/releases");
    expect(summary.hoverItems[0]?.peakRxBps).toBe(20_000_000);
  });

  it("resolves timestamp-specific downloads for chart crosshair tooltips", () => {
    const samples = new Map<string, Sample[]>([
      [
        "dell-jw22zc3",
        [
          makeSample(100, [{ resource: "crates.io", rxBps: 5_000_000, cachedBps: 0 }]),
          makeSample(120, [{ resource: "archive.ubuntu.com", rxBps: 9_000_000, cachedBps: 0 }]),
        ],
      ],
    ]);
    const atEarly = summarizeDownloadsAt(HOSTS, samples, 102);
    expect(atEarly.hasTelemetry).toBe(true);
    expect(atEarly.items.map((item) => item.resource)).toEqual(["crates.io"]);
    const atSpike = summarizeDownloadsAt(HOSTS, samples, 118);
    expect(atSpike.items.map((item) => item.resource)).toEqual(["archive.ubuntu.com"]);
    expect(cacheShareText(2_000_000, 8_000_000)).toBe("80% cached");
    expect(cacheShareText(0, 8_000_000)).toBe("cached");
    expect(cacheShareText(8_000_000, 0)).toBeUndefined();
  });
});
