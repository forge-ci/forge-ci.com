// Raw host telemetry payloads shared by unit tests.

export const BTRFS_RAW = {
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

export const JANITOR_RAW = {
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

export const DEPLOY_MODE_RAW = {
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
