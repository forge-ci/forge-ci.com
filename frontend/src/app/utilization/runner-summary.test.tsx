// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { parseAttestation, parseHosts, type HostStatus } from "../../api";
import type { NetworkDownloadsSummary } from "../../net-downloads";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { dashboardInventory, runnerStatuses } from "../fixtures/hosts";
import { RunnerSummary } from "./runner-summary";
import { adminView, runnerSummary, type RunnerSummaryInput } from "./runner-summary-model";
import { FleetSlots, HostLaneSlots } from "./slot-breakdown";

afterEach(cleanup);

const view = { hasTelemetry: false, totalRxBps: 0, totalCachedBps: 0 };
const NO_DOWNLOADS = {
  hasTelemetry: false,
  live: { ...view, totalRxBytes: 0, totalCachedBytes: 0, items: [] },
  window: { ...view, totalRxBytes: 0, totalCachedBytes: 0, items: [] },
  hoverMode: "unavailable",
  hoverItems: [],
} satisfies NetworkDownloadsSummary;

function input(now: number = FIXTURE_NOW): RunnerSummaryInput {
  const statuses: HostStatus[] = parseHosts(runnerStatuses());
  const latest = statuses.flatMap((status) =>
    status.latest === null ? [] : [[status.host.id, status.latest] as const],
  );
  return {
    hosts: statuses.map((status) => status.host),
    runnerSamples: new Map(latest),
    samples: new Map(latest.map(([id, sample]) => [id, [sample]])),
    hardware: new Map(
      statuses.flatMap((s) => (s.hardware === undefined ? [] : [[s.host.id, s.hardware]])),
    ),
    deployModes: new Map(
      statuses.flatMap((s) => (s.deploy_mode === undefined ? [] : [[s.host.id, s.deploy_mode]])),
    ),
    adminJobs: statuses.find((status) => status.adminJobs !== undefined)?.adminJobs,
    downloads: (hostId) =>
      hostId === "dell-fsx3mn2"
        ? {
            ...NO_DOWNLOADS,
            hasTelemetry: true,
            hoverMode: "live",
            live: { ...NO_DOWNLOADS.live, hasTelemetry: true, totalRxBps: 9_400_000 },
          }
        : NO_DOWNLOADS,
    now,
  };
}

test("the heading totals fresh runner counts and says when a runner is missing", () => {
  expect(runnerSummary(input()).total).toBe("5 (partial, 1 of 2 hosts)");
  expect(runnerSummary({ ...input(), hosts: dashboardInventory }).total).toBe(
    "5 (partial, 1 of 3 hosts)",
  );
  // Counts older than 30 seconds are not trusted.
  expect(runnerSummary(input(FIXTURE_NOW + 60)).total).toBe("Unavailable");
});

test("a busy runner shows load over slots, deploy state and attestation work", () => {
  const [busy, silent] = runnerSummary(input()).loads;
  expect(busy?.ci).toBe("5 / 24");
  expect(busy?.detail).toBe(
    "CPU 29% (busy 27% · iowait 2.3%) · Peak core 85% · 83.0 °C · Load 0.47 per CPU",
  );
  expect(busy?.deploy?.pill.label).toBe("Deploy · Draining");
  expect(busy?.deploy?.title).toBe("abcdef1234567 · waiting for 1 active job");
  expect(busy?.downloads).toEqual({ active: true, text: "↓ 9.4 MB/s" });
  expect(busy?.attestation?.running).toBe(8);

  expect(silent?.ci).toBe("Unavailable");
  expect(silent?.detail).toBeUndefined();
  expect(silent?.attestation).toBeUndefined();
});

test("attestations read running over the worker's slot limit once soldr publishes it", () => {
  const tile = (limit?: number): string | null | undefined => {
    const base = input();
    const sample = base.runnerSamples.get("dell-fsx3mn2");
    if (sample?.attestation === undefined) throw new Error("fixture lost its attestation work");
    const { attestation } = sample;
    const withLimit = limit === undefined ? attestation : { ...attestation, slots: limit };
    const runnerSamples = new Map(base.runnerSamples).set("dell-fsx3mn2", {
      ...sample,
      attestation: withLimit,
    });
    const { container } = render(<RunnerSummary {...runnerSummary({ ...base, runnerSamples })} />);
    const values = container.querySelectorAll("[data-ui=host-load] [data-ui=tile-value]");
    cleanup();
    return values[1]?.textContent;
  };
  expect(tile()).toBe("8");
  expect(tile(29)).toBe("8 / 29");
});

test("the slot limit is read from the payload and ignored when malformed", () => {
  const parsed = (slots: unknown): number | undefined =>
    parseAttestation({ running: 0, cpu_pct: 0, observed_at: 1, requests: [], slots })?.slots;
  expect(parsed(29)).toBe(29);
  expect(parsed(null)).toBeUndefined();
  expect(parsed("29")).toBeUndefined();
});

test("the admin droplet lists counts, failures first, and its last runs newest first", () => {
  const admin = runnerSummary(input()).loads[2]?.admin;
  expect(admin?.running).toBe("4");
  expect(admin?.counts).toEqual([
    ["Quick runners", "3 / 16"],
    ["Services up", "2"],
    ["Timers active", "2"],
    ["Failed", "1"],
  ]);
  expect(admin?.freshness).toBe("Last observed 4s ago");
  expect(admin?.lines[0]).toEqual({ text: "Failed · forge-prune.service", failed: true });
  expect(admin?.runs.map((run) => run.failed)).toEqual([true, false]);
  expect(admin?.runs[0]?.text).toContain("forge-prune.service · exit-code (exit 2) · 3.25s");

  expect(adminView(undefined, FIXTURE_NOW).freshness).toBe("Awaiting admin snapshot");
});

test("the card keeps the hooks the downloads dialog and the details popover rely on", () => {
  const { container } = render(<RunnerSummary {...runnerSummary(input())} />);
  expect(container.querySelector("h2")?.textContent).toBe(
    "GitHub Actions jobs running on Dell runners: 5 (partial, 1 of 2 hosts)",
  );
  const loads = [...container.querySelectorAll("[data-ui=host-load]")];
  expect(loads).toHaveLength(3);

  const head = loads[0]?.querySelector("[data-host-load-head]");
  expect(head?.getAttribute("data-worker-downloads")).toBe("dell-fsx3mn2");
  const trigger = head?.querySelector("button[data-active]");
  expect(trigger?.getAttribute("data-worker-downloads-trigger")).toBe("dell-fsx3mn2");
  expect(trigger?.getAttribute("aria-label")).toBe("dell-fsx3mn2 network downloads: ↓ 9.4 MB/s");
  expect(head?.querySelector("[data-pill]")?.getAttribute("title")).toContain("abcdef1234567");
  expect(loads[1]?.querySelector("[data-worker-downloads]")).toBeNull();

  const requests = [...(loads[0]?.querySelectorAll("[data-ui=requests] li") ?? [])];
  expect(requests).toHaveLength(7);
  expect(requests.at(-1)?.textContent).toBe("+2 more in Attestations tab");

  const popover = loads[2]?.querySelector("#admin-job-inventory");
  expect(popover?.getAttribute("popover")).toBe("auto");
  expect(popover?.getAttribute("role")).toBe("dialog");
  const [open, close] = [...(loads[2]?.querySelectorAll("button[popovertarget]") ?? [])];
  expect(open?.getAttribute("popovertarget")).toBe("admin-job-inventory");
  expect(close?.getAttribute("popovertargetaction")).toBe("hide");
  expect(close?.hasAttribute("autofocus")).toBe(true);
  expect(loads[2]?.querySelector("[data-ui=admin-summary] [data-ui=tile-value]")?.textContent).toBe(
    "4",
  );
});

test("the slot breakdown renders a one-line preview, pops up details on hover, and opens GitOps on click", () => {
  const onOpenGitOps = vi.fn();
  const { container, getByText, queryByText } = render(
    <HostLaneSlots
      onOpenGitOps={onOpenGitOps}
      slots={{
        host: "dell-jw22zc3",
        dynamic_cap: 16,
        busy: 1,
        starting: 0,
        idle: 0,
        free: 15,
        static: { lane: "twp", cap: null, busy: 3, idle: 4 },
        lanes: [
          {
            lane: "fastled",
            cap: 4,
            busy: 1,
            starting: 0,
            idle: 0,
            free: 3,
            queued: 1,
            room: 3,
            blocked: 1,
            blocked_reason: "Memory PSI brake",
          },
        ],
        mem_available_bytes: null,
        memory_psi_pct: null,
        io_psi_pct: null,
      }}
    />,
  );
  const trigger = container.querySelector<HTMLAnchorElement>('[data-slot-preview="dell-jw22zc3"]');
  expect(trigger).not.toBeNull();
  expect(trigger?.getAttribute("href")).toBe("#gitops");
  expect(trigger?.textContent).toContain("2 lanes · twp 3, fastled 1");
  expect(trigger?.textContent).toContain("Memory PSI brake");
  expect(trigger?.textContent).toContain("GitOps →");
  // The full per-lane panels are not rendered until hover or focus.
  expect(container.querySelector('[data-slot-summary="dell-jw22zc3"]')).toBeNull();
  expect(queryByText("3 busy · 4 idle")).toBeNull();

  if (trigger === null) throw new Error("missing lane preview link");
  fireEvent.mouseEnter(trigger);
  const summary = container.querySelector('[data-slot-summary="dell-jw22zc3"]');
  expect(summary).not.toBeNull();
  expect(summary?.querySelector('[data-slot-lane="fastled"]')?.textContent).toContain(
    "Memory PSI brake",
  );
  expect(getByText("3 busy · 4 idle")).toBeTruthy();
  expect(summary?.querySelector("[data-slot-summary-foot]")?.textContent).toContain(
    "Click to open GitOps",
  );

  fireEvent.keyDown(window, { key: "Escape" });
  expect(container.querySelector('[data-slot-summary="dell-jw22zc3"]')).toBeNull();

  fireEvent.focus(trigger);
  expect(container.querySelector('[data-slot-summary="dell-jw22zc3"]')).not.toBeNull();
  fireEvent.blur(trigger);
  expect(container.querySelector('[data-slot-summary="dell-jw22zc3"]')).toBeNull();

  fireEvent.mouseEnter(trigger);
  fireEvent.click(trigger);
  expect(onOpenGitOps).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[data-slot-summary="dell-jw22zc3"]')).toBeNull();
});

test("FleetSlots and HostLaneSlots render STATIC badges, status pills, and reason tooltips for static lanes", () => {
  const { container: dynamicOnly } = render(
    <FleetSlots
      fleet={[
        { lane: "fastled", busy: 2, queued: 1 },
        { lane: "forge-ci", busy: 3, queued: 0 },
      ]}
    />,
  );
  expect(dynamicOnly.querySelector("[data-static-badge]")).toBeNull();
  expect(dynamicOnly.querySelector("[data-static-status]")).toBeNull();
  cleanup();

  const { container: fleetContainer } = render(
    <FleetSlots
      fleet={[
        { lane: "fastled", busy: 2, queued: 1 },
        {
          lane: "acme-static",
          busy: 0,
          queued: null,
          static: true,
          static_status: "unprovisioned",
          blocker: "missing_github_app",
          reason: "AcmeCorp has not installed forge-quick-runners",
        },
        {
          lane: "twp",
          busy: 2,
          queued: null,
          static: true,
          static_status: "exemption_stale",
          blocker: "missing_github_app",
          reason: "App installed; ready to graduate",
        },
      ]}
    />,
  );
  expect(fleetContainer.querySelectorAll("[data-static-badge]")).toHaveLength(2);
  const unprov = fleetContainer.querySelector('[data-static-status="unprovisioned"]');
  expect(unprov?.textContent).toBe("Unprovisioned");
  expect(unprov?.getAttribute("title")).toContain("missing_github_app");
  expect(unprov?.getAttribute("title")).toContain("AcmeCorp has not installed forge-quick-runners");
  const ready = fleetContainer.querySelector('[data-static-status="exemption_stale"]');
  expect(ready?.textContent).toBe("Ready for dynamic JIT");
  cleanup();

  const { container } = render(
    <HostLaneSlots
      slots={{
        host: "dell-fsx3mn2",
        dynamic_cap: 16,
        busy: 2,
        starting: 0,
        idle: 0,
        free: 14,
        lanes: [
          {
            lane: "forge-ci",
            cap: 8,
            busy: 2,
            starting: 0,
            idle: 0,
            free: 6,
            queued: 0,
            room: 6,
            blocked: 0,
            blocked_reason: null,
          },
        ],
        static: null,
        static_lanes: [
          {
            lane: "acme-static",
            cap: 4,
            busy: 0,
            idle: 0,
            online: 0,
            org: "AcmeCorp",
            status: "unprovisioned",
            blocker: "missing_github_app",
            reason: "AcmeCorp has no dispatcher App",
          },
          {
            lane: "twp",
            cap: 8,
            busy: 2,
            idle: 4,
            online: 6,
            org: "TechWatchProject",
            status: "ready_for_dynamic_jit",
            blocker: "missing_github_app",
            reason: "App installed; ready to graduate",
            discovered_installation_id: 193439247,
          },
        ],
        mem_available_bytes: null,
        memory_psi_pct: null,
        io_psi_pct: null,
      }}
    />,
  );
  const trigger = container.querySelector<HTMLAnchorElement>('[data-slot-preview="dell-fsx3mn2"]');
  if (trigger === null) throw new Error("missing preview trigger");
  expect(trigger.textContent).toContain("3 lanes · forge-ci 2, twp 2");
  fireEvent.mouseEnter(trigger);
  const summary = container.querySelector('[data-slot-summary="dell-fsx3mn2"]');
  expect(summary?.querySelectorAll("[data-static-badge]")).toHaveLength(2);
  expect(summary?.querySelector('[data-static-lane="acme-static"]')?.textContent).toContain(
    "Unprovisioned",
  );
  expect(summary?.querySelector('[data-static-reason="acme-static"]')?.textContent).toContain(
    "AcmeCorp has no dispatcher App",
  );
  expect(summary?.querySelector('[data-static-lane="twp"]')?.textContent).toContain(
    "Ready for dynamic JIT",
  );
});
