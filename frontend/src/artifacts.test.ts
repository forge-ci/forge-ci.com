// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ArtifactCacheContent, ArtifactCacheSummary } from "./app/artifacts/artifact-cache";
import { ArtifactCacheCard } from "./app/artifacts/card";
import {
  computeDirectR2Split,
  computeHitRatio,
  computeR2Budget,
  computeRelayRss,
  computeSpoolUsage,
  DEFAULT_R2_BUDGET_BYTES,
  DEFAULT_RENDER_SPOOL_BYTES,
  formatArtifactBytes,
  parseArtifactCacheStatus,
  parseJanitorSweepResult,
  RENDER_RELAY_RAM_CAP_BYTES,
  RENDER_RELAY_RAM_WARN_BYTES,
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
    directR2UploadsCompleted: 0,
    directR2BytesUploaded: 0,
    directR2FallbacksToRelay: 0,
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
  expect(r2.valueText).toContain("50%");
  expect(r2.valueText).toContain("4.0 GiB / 8.0 GiB");
  expect(r2.detailText).toContain("10 GB free tier");

  const card = new ArtifactCacheCard();
  card.update(status);
  expect(card.element.hidden).toBe(false);
  expect(card.element.textContent).toContain("Artifact Cache");
  expect(card.element.textContent).toContain("Degraded");
  expect(card.element.textContent).toContain("80% stream");
  expect(card.element.textContent).toContain("Direct R2: 0 / 48 uploads (0.0%)");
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

  const { container } = render(createElement(ArtifactCacheContent, { status: unconfigured }));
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

test("computes direct-R2 bypass split and renders relay RSS with warning threshold", () => {
  expect(computeDirectR2Split(null).label).toBe("No uploads yet");

  const split = computeDirectR2Split({
    uploadsStarted: 40,
    uploadsCompleted: 40,
    uploadsFailed: 0,
    streamLeasesGranted: 10,
    r2RedirectsGranted: 30,
    bytesUploadedTotal: 16 * 1024 ** 3,
    bytesStreamedTotal: 2 * 1024 ** 3,
    r2CommitErrors: 0,
    directR2UploadsCompleted: 30,
    directR2BytesUploaded: 12 * 1024 ** 3,
    directR2FallbacksToRelay: 2,
  });
  expect(split.directSharePct).toBe(75);
  expect(split.relayUploads).toBe(10);
  expect(split.label).toBe("75% direct R2");
  expect(split.summaryText).toBe("Direct R2: 30 / 40 uploads (75%) · 12.0 GiB");
  expect(split.detail).toContain("2 relay fallbacks");

  // Healthy RSS (< 384 MiB) renders without warning tint.
  const healthyStatus = parseArtifactCacheStatus({
    configured: true,
    reachable: true,
    error: null,
    service_url: "https://artifacts.forge-ci.com",
    status: "online",
    uptime_secs: 600,
    active_entries: 3,
    active_stream_leases: 0,
    max_r2_bytes: DEFAULT_R2_BUDGET_BYTES,
    r2_bytes_used: 2 * 1024 ** 3,
    process_rss_bytes: 42 * 1024 ** 2,
    counters: {
      uploads_started: 40,
      uploads_completed: 40,
      uploads_failed: 0,
      stream_leases_granted: 10,
      r2_redirects_granted: 30,
      bytes_uploaded_total: 16 * 1024 ** 3,
      bytes_streamed_total: 2 * 1024 ** 3,
      r2_commit_errors: 0,
      direct_r2_uploads_completed: 30,
      direct_r2_bytes_uploaded: 12 * 1024 ** 3,
      direct_r2_fallbacks_to_relay: 2,
    },
    alerts: [],
    fetched_at: 1_700_000_000,
  });

  const healthyRss = computeRelayRss(healthyStatus);
  expect(healthyRss).not.toBeNull();
  expect(healthyRss?.warn).toBe(false);
  expect(healthyRss?.capBytes).toBe(RENDER_RELAY_RAM_CAP_BYTES);
  expect(healthyRss?.valueText).toBe("Relay RAM: 42.0 MiB / 512 MiB");

  const card = new ArtifactCacheCard();
  card.update(healthyStatus);
  expect(card.element.querySelectorAll('[role="meter"]')).toHaveLength(3);
  expect(card.element.textContent).toContain("Relay RAM: 42.0 MiB / 512 MiB");
  expect(card.element.textContent).toContain("Direct R2: 30 / 40 uploads (75%) · 12.0 GiB");
  expect(card.element.textContent).toContain("25% (2.0 GiB / 8.0 GiB)");
  expect(card.element.textContent).toContain("21% of 10 GB free tier");
  expect(card.element.querySelector(".artifact-bar-warning")).toBeNull();

  // High RSS (>= 384 MiB) applies warning tint on the RSS bar.
  const warnStatus = parseArtifactCacheStatus({
    configured: true,
    reachable: true,
    error: null,
    service_url: "https://artifacts.forge-ci.com",
    status: "online",
    process_rss_bytes: RENDER_RELAY_RAM_WARN_BYTES,
    alerts: [],
    fetched_at: 1_700_000_010,
  });
  const warnRss = computeRelayRss(warnStatus);
  expect(warnRss?.warn).toBe(true);
  expect(warnRss?.valueText).toBe("Relay RAM: 384 MiB / 512 MiB");

  card.update(warnStatus);
  const warnBar = card.element.querySelector(".artifact-bar-warning");
  expect(warnBar).not.toBeNull();
  expect(warnBar?.textContent).toContain("Relay RAM: 384 MiB / 512 MiB");
  expect(warnBar?.querySelector(".artifact-bar-warn")).not.toBeNull();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("ArtifactCacheCard recovers after a stalled fetch times out without latching in-flight", async () => {
  vi.useFakeTimers();
  let calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    calls += 1;
    if (calls === 1) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      });
    }
    return Promise.resolve(
      Response.json({
        configured: true,
        reachable: true,
        error: null,
        service_url: "https://artifacts.forge-ci.com",
        status: "online",
        uptime_secs: 120,
        active_entries: 5,
        active_stream_leases: 1,
        alerts: [],
        fetched_at: 1_700_000_050,
      }),
    );
  });

  const card = new ArtifactCacheCard();
  const firstRefresh = card.refresh(500);
  // Concurrent call while first is still running is dropped cleanly (single-flight).
  await card.refresh(500);
  expect(calls).toBe(1);

  await vi.advanceTimersByTimeAsync(500);
  await firstRefresh;
  expect(card.element.hidden).toBe(true);

  // Subsequent refresh succeeds and renders the card once the timed-out flight cleared.
  await card.refresh(500);
  expect(calls).toBe(2);
  expect(card.element.hidden).toBe(false);
  expect(card.element.textContent).toContain("Online");
  expect(card.element.textContent).toContain("5");
  card.dispose();
});

test("renders abbreviated summary strip in sync with full card and triggers jump callback", () => {
  const onOpenFull = vi.fn();
  const card = new ArtifactCacheCard({ onOpenFull });
  expect(card.element.hidden).toBe(true);
  expect(card.summaryElement.hidden).toBe(true);

  const status = parseArtifactCacheStatus({
    configured: true,
    reachable: true,
    error: null,
    service_url: "https://artifacts.forge-ci.com",
    status: "online",
    spool_disk_total_bytes: DEFAULT_RENDER_SPOOL_BYTES,
    spool_disk_used_bytes: 3_500_000_000,
    spool_utilization_pct: 35,
    max_r2_bytes: DEFAULT_R2_BUDGET_BYTES,
    r2_bytes_used: 2 * 1024 ** 3,
    counters: {
      uploads_started: 10,
      uploads_completed: 10,
      uploads_failed: 0,
      stream_leases_granted: 6,
      r2_redirects_granted: 4,
      bytes_uploaded_total: 1024 ** 3,
      bytes_streamed_total: 512 * 1024 ** 2,
      r2_commit_errors: 0,
    },
    alerts: [{ code: "high_r2", severity: "warning", message: "R2 nearing cap" }],
    fetched_at: 1_700_000_100,
  });

  card.update(status);
  expect(card.element.hidden).toBe(false);
  expect(card.summaryElement.hidden).toBe(false);
  expect(card.summaryElement.textContent).toContain("Artifact Cache");
  expect(card.summaryElement.textContent).toContain("R2 25%");
  expect(card.summaryElement.textContent).toContain("Spool 35%");
  expect(card.summaryElement.textContent).toContain("60% stream");
  expect(card.summaryElement.textContent).toContain("1 alert");

  const jump = card.summaryElement.querySelector<HTMLButtonElement>("[data-artifact-open-full]");
  expect(jump?.textContent).toContain("Full stats in GitOps");
  jump?.click();
  expect(onOpenFull).toHaveBeenCalledTimes(1);

  const pureSummary = render(createElement(ArtifactCacheSummary, { status })).container;
  expect(pureSummary.querySelector("[data-artifact-open-full]")).toBeNull();
  card.dispose();
});
