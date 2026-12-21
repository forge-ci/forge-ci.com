// Mock `/api/hosts` payload shared by unit tests and Playwright screenshots.
import { METRIC_FIELDS } from "../../api";
import { FIXTURE_NOW } from "./git-ops";

/** One `/api/hosts` entry. Extra keys are the optional per-host reports. */
export interface FixtureStatus {
  readonly host: {
    readonly id: string;
    readonly label: string;
    readonly role: string;
    readonly location: string;
  };
  readonly latest: Record<string, unknown> | null;
  readonly [key: string]: unknown;
}

export const r640Host = {
  id: "dell-jw09673",
  label: "dell-jw09673",
  role: "Dell PowerEdge R640: self-hosted GitHub Actions runner pool",
  location: "on-prem",
};

/** Bootstrap order matters: the admin droplet keeps the third chart color. */
export const dashboardInventory: readonly FixtureStatus["host"][] = [
  { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "on-prem" },
  { id: "dell-fsx3mn2", label: "dell-fsx3mn2", role: "runner", location: "on-prem" },
  { id: "admin-droplet", label: "Admin droplet", role: "admin", location: "nyc1" },
  r640Host,
];

const GIB = 1024 ** 3;
const SECTOR = 512;

function sample(
  ts: number,
  cpuPct: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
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
    ...extra,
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

export function hostPower(
  now: number = FIXTURE_NOW,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    observed_at: now - 3,
    profile: "eco",
    cpu_power_w: 192.4,
    cpu_cap_w: 190.0,
    cpu_short_term_cap_w: 220.0,
    cpu_baseline_tdp_w: 300.0,
    chassis_power_w: 324.0,
    chassis_cap_w: 392.0,
    circuit_name: "lab-15a-west",
    circuit_max_continuous_w: 1440.0,
    socket_watts: [96.1, 96.3],
    avg_freq_mhz: 2380.0,
    governor: "performance",
    boost_enabled: true,
    c_states_enabled: true,
    cap_utilization_pct: 100.0,
    tdp_reduction_pct: 36.7,
    policy_drift: false,
    ...overrides,
  };
}

/**
 * Three hosts, one per status: live with hardware and all telemetry sections,
 * silent for five minutes, and never reported.
 */
export function hostStatuses(now: number = FIXTURE_NOW): FixtureStatus[] {
  return [
    {
      host: { id: "dell-fsx3mn2", label: "dell-fsx3mn2", role: "runner", location: "lab" },
      online: true,
      last_seen: now,
      latest: sample(now, 29.4, {
        diagnostics: {
          cpu_max_core_pct: 85.3,
          cpu_temp_max_c: 83,
          vm: {
            dirty_bytes: Math.round(10.2 * GIB),
            writeback_bytes: Math.round(0.3 * GIB),
            dirty_limit_bytes: 25 * GIB,
            dirty_limit_pct: 40.8,
            dirty_background_limit_bytes: Math.round(12.5 * GIB),
            dirty_background_pct: 84,
            write_cache_bytes: Math.round(10.5 * GIB),
            write_cache_util_pct: 42,
            dirty_limit_ram_pct: 19.5,
            write_cancel_pct: 64,
            dirty_mode: "ratio",
            dirty_ratio: 20,
            dirty_background_ratio: 10,
            dirty_expire_centisecs: 3000,
          },
          devices: {},
        },
      }),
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

/** The `/api/history` payload holding the latest sample of each reporting host. */
export function hostHistory(
  now: number = FIXTURE_NOW,
  statuses: readonly FixtureStatus[] = hostStatuses(now),
): Record<string, unknown> {
  const hosts: Record<string, unknown> = {};
  for (const status of statuses) {
    const { latest } = status;
    if (latest === null) continue;
    hosts[status.host.id] = {
      ts: [latest["ts"]],
      columns: Object.fromEntries(METRIC_FIELDS.map((field) => [field, [latest[field]]])),
      diagnostics: [latest["diagnostics"]],
    };
  }
  return { now, hosts };
}

function adminJobs(now: number): Record<string, unknown> {
  const run = (ago: number, result: string, exit: number, seconds: number): unknown => ({
    finished_at: now - ago,
    duration_s: seconds,
    result,
    exit_status: exit,
  });
  return {
    observed_at: now - 4,
    quick_online: 16,
    quick_busy: 3,
    units: [
      { name: "forge-signal.service", oneshot: false, active: "active", sub: "running" },
      { name: "forge-ghd.service", oneshot: false, active: "active", sub: "running" },
      {
        name: "forge-backup.service",
        oneshot: true,
        active: "activating",
        sub: "start",
        last_run: run(86_400, "success", 0, 412),
      },
      {
        name: "forge-prune.service",
        oneshot: true,
        active: "failed",
        sub: "failed",
        last_run: run(600, "exit-code", 2, 3.25),
      },
      { name: "forge-backup.timer", oneshot: false, active: "active", sub: "waiting" },
      { name: "forge-prune.timer", oneshot: false, active: "active", sub: "waiting" },
    ],
  };
}

function attestation(now: number): Record<string, unknown> {
  const crates = ["soldr-core", "soldr-cache", "ghd", "signal", "prooft-rs", "forge-agent", "zcc"];
  return {
    running: crates.length + 1,
    cpu_pct: 12.5,
    observed_at: now - 3,
    requests: [
      ...crates.map((crate, index) => ({
        crate,
        command: "cargo clippy --all-targets",
        elapsed_s: 20 + index * 15,
        cpu_pct: 1.5 + index,
      })),
      { crate: null, command: "cargo fmt --check", elapsed_s: 4, cpu_pct: 0.2 },
    ],
  };
}

/**
 * The Utilization summary in every state: a busy runner with lanes, downloads,
 * attestation work and a deploy in progress; a silent runner; and the admin
 * droplet with a failed unit and a job running.
 */
export function runnerStatuses(now: number = FIXTURE_NOW): FixtureStatus[] {
  const [busy, silent, admin] = hostStatuses(now);
  if (busy === undefined || silent === undefined || admin === undefined) return [];
  const diagnostics = {
    cpu_on_pct: 27.1,
    cpu_iowait_pct: 2.3,
    cpu_max_core_pct: 85.3,
    cpu_temp_max_c: 83,
    net_resources: [
      { resource: "static.crates.io", rx_bps: 9_400_000, cached_bps: 1_200_000, requests: 14 },
    ],
    devices: {},
  };
  return [
    {
      ...busy,
      latest: sample(now, 29.4, {
        gh_jobs_running: 5,
        gh_jobs_updated_at: now - 2,
        gh_runner_slots: 24,
        gh_runner_slots_updated_at: now - 2,
        gh_lanes: [
          { name: "build", max: 16, busy: 4 },
          { name: "quick", max: 8, busy: 1 },
        ],
        attestation: attestation(now),
        diagnostics,
      }),
    },
    silent,
    {
      ...admin,
      online: true,
      last_seen: now,
      latest: sample(now, 11.6, { cpu_count: 2, load1: 0.5 }),
      admin_jobs: adminJobs(now),
    },
  ];
}
