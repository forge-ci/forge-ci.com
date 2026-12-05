// Mock `/api/hosts` and `/api/history` payloads with per-resource download telemetry.
import { METRIC_FIELDS } from "../../api";
import { FIXTURE_NOW } from "./git-ops";
import type { FixtureStatus } from "./hosts";

interface WireResource {
  readonly resource: string;
  readonly rx_bps: number;
  readonly cached_bps: number;
  readonly requests: number;
  readonly source: string;
}

const MBPS = 1_000_000;

/** `[name, WAN Mbit/s, cache Mbit/s, requests, source]` */
type ResourceRow = readonly [string, number, number, number, string?];

function resources(rows: readonly ResourceRow[]): WireResource[] {
  return rows.map(([name, rxMbps, cachedMbps, requests, source]) => ({
    resource: name,
    rx_bps: rxMbps * MBPS,
    cached_bps: cachedMbps * MBPS,
    requests,
    source: source ?? "url-cache",
  }));
}

const RESOURCES: Readonly<Record<string, readonly WireResource[] | undefined>> = {
  "dell-jw22zc3": resources([
    ["crates.io", 18.4, 4.2, 34],
    ["github.com/forge-ci/soldr", 11.6, 0, 4, "snapshot"],
    ["pypi.org", 3.1, 14.8, 19],
    ["static.rust-lang.org", 1.9, 0, 2],
  ]),
  "dell-fsx3mn2": resources([
    ["crates.io", 6.2, 1.8, 12],
    ["archive.ubuntu.com", 14.5, 0, 22, "apt-cache"],
    ["actions-cache", 0, 0.95, 3, "actions-cache"],
  ]),
};

const HOSTS = [
  ["dell-jw22zc3", "Dell VxRail E640 runner pool", "on-prem", 35 * MBPS],
  ["dell-fsx3mn2", "Dell VxRail E640 runner pool", "on-prem", 21.65 * MBPS],
  ["admin-droplet", "DigitalOcean droplet", "nyc1", 1.4 * MBPS],
] as const;

function sample(ts: number, hostId: string, netRx: number): Record<string, unknown> {
  const reported = RESOURCES[hostId];
  return {
    ...Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1])),
    ts,
    cpu_pct: 48,
    cpu_count: 64,
    load1: 18.4,
    mem_total_bytes: 128 * 2 ** 30,
    mem_used_bytes: 72 * 2 ** 30,
    net_rx_bps: netRx,
    net_tx_bps: 1_200_000,
    uptime_s: 86_400,
    ...(reported === undefined ? {} : { diagnostics: { devices: {}, net_resources: reported } }),
  };
}

/** Two runner hosts that report downloads and an admin droplet that does not. */
export function netDownloadStatuses(now: number = FIXTURE_NOW): FixtureStatus[] {
  return HOSTS.map(([id, role, location, netRx]) => ({
    host: { id, label: id === "admin-droplet" ? "Admin droplet" : id, role, location },
    online: true,
    last_seen: now,
    latest: {
      ...sample(now, id, netRx),
      ...(id === "admin-droplet"
        ? {}
        : {
            gh_jobs_running: 5,
            gh_jobs_updated_at: now - 1,
            gh_runner_slots: 10,
            gh_runner_slots_updated_at: now - 1,
          }),
    },
  }));
}

/** Ninety seconds of samples, five seconds apart, with steady downloads. */
export function netDownloadHistory(now: number = FIXTURE_NOW): Record<string, unknown> {
  const times = Array.from({ length: 18 }, (_, index) => now - (17 - index) * 5);
  const hosts: Record<string, unknown> = {};
  for (const [id, , , netRx] of HOSTS) {
    const samples = times.map((ts) => sample(ts, id, netRx));
    hosts[id] = {
      ts: times,
      columns: Object.fromEntries(
        METRIC_FIELDS.map((field) => [field, samples.map((entry) => entry[field])]),
      ),
      diagnostics: samples.map((entry) => entry["diagnostics"] ?? null),
    };
  }
  return { now, seconds: 900, hosts };
}
