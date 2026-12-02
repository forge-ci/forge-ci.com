// @vitest-environment happy-dom
import { expect, test } from "vitest";
import {
  ArtifactCacheCard,
  buildArtifactCacheContent,
  computeHitRatio,
  computeR2Budget,
  computeSpoolUsage,
  DEFAULT_R2_BUDGET_BYTES,
  DEFAULT_RENDER_SPOOL_BYTES,
  formatArtifactBytes,
  parseArtifactCacheStatus,
  parseJanitorSweepResult,
} from "./artifacts";

test("formats artifact bytes and hit ratios cleanly", () => {
  expect(formatArtifactBytes(null)).toBe("—");
  expect(formatArtifactBytes(0)).toBe("0 B");
  expect(formatArtifactBytes(1536)).toBe("1.5 KiB");
  expect(formatArtifactBytes(8 * 1024 ** 3)).toBe("8.0 GiB");

  const emptyRatio = computeHitRatio(null);
  expect(emptyRatio.label).toBe("No transfers yet");
  expect(emptyRatio.streamSharePct).toBeNull();

  const activeRatio = computeHitRatio({
    uploadsStarted: 10,
    uploadsCompleted: 10,
    uploadsFailed: 0,
    streamLeasesGranted: 75,
    r2RedirectsGranted: 25,
    bytesUploadedTotal: 1_000_000,
    bytesStreamedTotal: 750_000,
    r2CommitErrors: 0,
  });
  expect(activeRatio.streamSharePct).toBe(75);
  expect(activeRatio.r2SharePct).toBe(25);
  expect(activeRatio.label).toBe("75% stream");
  expect(activeRatio.detail).toContain("75 stream · 25 R2");
});

test("parses configured summary, spool utilization, R2 budget, and alerts", () => {
  const status = parseArtifactCacheStatus({
    configured: true,
    reachable: true,
    error: null,
    service_url: "https://artifacts.forge-ci.com",
    status: "degraded",
    uptime_secs: 7200,
    active_entries: 12,
    active_stream_leases: 4,
    spool_bytes_live: 2 * 1024 ** 3,
    spool_disk_total_bytes: DEFAULT_RENDER_SPOOL_BYTES,
    spool_disk_used_bytes: 6_000_000_000,
    spool_disk_free_bytes: 4_000_000_000,
    spool_utilization_pct: 60,
    max_r2_bytes: DEFAULT_R2_BUDGET_BYTES,
    r2_bytes_used: 4 * 1024 ** 3,
    r2_ttl_secs: 86_400,
    counters: {
      uploads_started: 50,
      uploads_completed: 48,
      uploads_failed: 2,
      stream_leases_granted: 40,
      r2_redirects_granted: 10,
      bytes_uploaded_total: 20 * 1024 ** 3,
      bytes_streamed_total: 16 * 1024 ** 3,
      r2_commit_errors: 1,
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
    ],
    fetched_at: 1_700_000_000,
  });

  const spool = computeSpoolUsage(status);
  expect(spool.pct).toBe(60);
  expect(spool.valueText).toContain("6.0 GB / 10.0 GB");

  const r2 = computeR2Budget(status);
  expect(r2.pct).toBe(50);
  expect(r2.valueText).toContain("4.0 GiB / 8.0 GiB");

  const card = new ArtifactCacheCard();
  card.update(status);
  expect(card.element.hidden).toBe(false);
  expect(card.element.textContent).toContain("Artifact Cache");
  expect(card.element.textContent).toContain("Degraded");
  expect(card.element.textContent).toContain("80% stream");
  expect(card.element.textContent).toContain("1 stream lease older than 120s");
  expect(card.element.textContent).toContain("4 active stream leases (stalled)");
  expect(card.element.querySelectorAll('[role="meter"]')).toHaveLength(2);
  expect(card.element.querySelector("details.artifact-details")).not.toBeNull();
});

test("hides card when unconfigured and renders unconfigured badge in pure builder", () => {
  const unconfigured = parseArtifactCacheStatus({
    configured: false,
    reachable: false,
    error: null,
    service_url: null,
    status: "unconfigured",
    alerts: [],
    fetched_at: 1_700_000_000,
  });
  const card = new ArtifactCacheCard();
  card.update(unconfigured);
  expect(card.element.hidden).toBe(true);

  const container = document.createElement("div");
  container.append(...buildArtifactCacheContent(unconfigured));
  expect(container.textContent).toContain("Unconfigured");
});

test("parses janitor sweep result counts and warnings", () => {
  const sweep = parseJanitorSweepResult({
    dry_run: true,
    r2_objects_scanned: 44,
    r2_expired_deleted: 6,
    r2_budget_evicted: 3,
    spools_unlinked: 1,
    warnings: ["r2 head timeout on 1 object"],
  });
  expect(sweep).not.toBeNull();
  expect(sweep?.dryRun).toBe(true);
  expect(sweep?.r2ObjectsScanned).toBe(44);
  expect(sweep?.r2ExpiredDeleted).toBe(6);
  expect(sweep?.r2BudgetEvicted).toBe(3);
  expect(sweep?.spoolsUnlinked).toBe(1);
  expect(sweep?.warnings).toEqual(["r2 head timeout on 1 object"]);
});
