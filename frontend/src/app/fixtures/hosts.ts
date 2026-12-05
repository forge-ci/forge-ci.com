// Mock `/api/hosts` payload shared by unit tests and Playwright screenshots.
import { METRIC_FIELDS } from "../../api";
import { FIXTURE_NOW } from "./git-ops";

const GIB = 1024 ** 3;
const SECTOR = 512;

function sample(ts: number, cpuPct: number): Record<string, unknown> {
  return {
    ...Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1])),
    ts,
    cpu_pct: cpuPct,
    cpu_count: 64,
    load1: 30.4,
    load5: 28,
    load15: 25,
    mem_total_bytes: 128 * GIB,
    mem_used_bytes: 50 * GIB,
    net_rx_bps: 12_500_000,
    net_tx_bps: 1_800_000,
    disk_read_bps: 4_200_000,
    disk_write_bps: 96_000_000,
    uptime_s: 36_000,
    diagnostics: { cpu_max_core_pct: 85.3, cpu_temp_max_c: 83, devices: {} },
  };
}

const hardware = {
  cpu: { model: "Intel(R) Xeon(R) Gold 6142 CPU @ 2.60GHz", sockets: 2, cores: 32, threads: 64 },
  mem_total_bytes: 131595264 * 1024,
  disks: [
    {
      name: "nvme0n1",
      model: "SPCC M.2 PCIe SSD",
      size_bytes: 1953525168 * SECTOR,
      kind: "nvme",
      labels: ["forge-build"],
      mounts: [],
    },
  ],
};

function btrfsLayers(now: number): Record<string, unknown> {
  return {
    observed_at: now - 10,
    filesystem: {
      path: "/var/lib/forge-build",
      total_bytes: 1000 * GIB,
      used_bytes: 350 * GIB,
      free_bytes: 650 * GIB,
    },
    layers: {
      delta_uppers: {
        source: "btrfs",
        total_bytes: 12 * GIB,
        exclusive_bytes: 9 * GIB,
        shared_bytes: 3 * GIB,
      },
      seed_snapshots: {
        source: "qgroup",
        total_bytes: 24 * GIB,
        exclusive_bytes: 4 * GIB,
        shared_bytes: 20 * GIB,
      },
    },
    summary: {
      total_bytes: 36 * GIB,
      exclusive_bytes: 13 * GIB,
      shared_bytes: 23 * GIB,
      free_bytes: 650 * GIB,
      cache_budget_bytes: 800 * GIB,
      over_budget: false,
    },
  };
}

function diskJanitor(now: number): Record<string, unknown> {
  return {
    observed_at: now - 5,
    overall_state: "warn",
    dry_run: false,
    mounts: [
      {
        path: "/",
        tier: "ssd",
        fs_type: "btrfs",
        present: true,
        state: "warn",
        total_gib: 930,
        used_gib: 711.5,
        avail_gib: 218.5,
        used_pct: 76.5,
        target_pct: 70,
        btrfs_unallocated_gib: 45,
        btrfs_unallocated_pct: 4.8,
        error: null,
      },
    ],
    gates_squota: {
      path: "/var/lib/soldr-dist/state/gates",
      present: true,
      state: "ok",
      source: "squota",
      used_gib: 30,
      limit_gib: 96,
      used_pct: 31.3,
      budget_pct: 60,
    },
    last_reclaim_bytes: { docker_builder: 2048 },
    total_reclaimed_bytes: 2048,
    actions_count: 2,
    skipped_locked: 1,
    warnings: ["mount / (ssd) at 76.5% [warn]"],
    errors: [],
  };
}

function deployMode(now: number): Record<string, unknown> {
  return {
    phase: "draining",
    updated_at: now - 2,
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
    started_at: now - 60,
    completed_at: null,
  };
}

/**
 * Three hosts, one per status: live with hardware and all telemetry sections,
 * silent for five minutes, and never reported.
 */
export function hostStatuses(now: number = FIXTURE_NOW): Record<string, unknown>[] {
  return [
    {
      host: { id: "dell-fsx3mn2", label: "dell-fsx3mn2", role: "runner", location: "lab" },
      online: true,
      last_seen: now,
      latest: sample(now, 29.4),
      hardware,
      btrfs_layers: btrfsLayers(now),
      disk_janitor: diskJanitor(now),
      deploy_mode: deployMode(now),
    },
    {
      host: { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "lab" },
      online: false,
      last_seen: now - 300,
      latest: sample(now - 300, 3.1),
      hardware,
    },
    {
      host: { id: "admin-droplet", label: "Admin droplet", role: "admin", location: "do" },
      online: false,
      last_seen: null,
      latest: null,
    },
  ];
}

/** The `/api/history` payload holding the same latest sample for each reporting host. */
export function hostHistory(now: number = FIXTURE_NOW): Record<string, unknown> {
  const hosts: Record<string, unknown> = {};
  for (const [id, ts, cpuPct] of [
    ["dell-fsx3mn2", now, 29.4],
    ["dell-jw22zc3", now - 300, 3.1],
  ] as const) {
    const latest = sample(ts, cpuPct);
    hosts[id] = {
      ts: [ts],
      columns: Object.fromEntries(METRIC_FIELDS.map((field) => [field, [latest[field]]])),
      diagnostics: [latest["diagnostics"]],
    };
  }
  return { now, hosts };
}
