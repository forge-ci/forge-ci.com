// Mock artifact cache status shared by unit tests and Playwright screenshots.
import { FIXTURE_NOW } from "./git-ops";

const GIB = 1024 ** 3;

/**
 * A degraded relay: one warning and one critical alert, relay memory past its
 * warning threshold, and a recorded janitor sweep.
 */
export function artifactCacheStatus(now: number = FIXTURE_NOW): Record<string, unknown> {
  return {
    configured: true,
    reachable: true,
    error: null,
    service_url: "https://artifacts.forge-ci.com",
    status: "degraded",
    uptime_secs: 7200,
    active_entries: 12,
    active_stream_leases: 4,
    spool_bytes_live: 2 * GIB,
    spool_disk_total_bytes: 10_000_000_000,
    spool_disk_used_bytes: 6_000_000_000,
    spool_disk_free_bytes: 4_000_000_000,
    spool_utilization_pct: 60,
    max_r2_bytes: 8 * GIB,
    r2_bytes_used: 7 * GIB,
    r2_ttl_secs: 86_400,
    process_rss_bytes: 400 * 1024 ** 2,
    counters: {
      uploads_started: 50,
      uploads_completed: 48,
      uploads_failed: 2,
      stream_leases_granted: 40,
      r2_redirects_granted: 10,
      bytes_uploaded_total: 20 * GIB,
      bytes_streamed_total: 16 * GIB,
      r2_commit_errors: 1,
      direct_r2_uploads_completed: 30,
      direct_r2_bytes_uploaded: 12 * GIB,
      direct_r2_fallbacks_to_relay: 2,
    },
    last_janitor_sweep: {
      dry_run: false,
      r2_objects_scanned: 100,
      r2_expired_deleted: 5,
      r2_budget_evicted: 2,
      spools_unlinked: 1,
      warnings: [],
    },
    alerts: [
      {
        code: "stalled_stream_lease",
        severity: "warning",
        message: "1 stream lease older than 120s",
      },
      { code: "r2_budget", severity: "critical", message: "R2 usage above 85% of budget" },
    ],
    fetched_at: now,
  };
}
