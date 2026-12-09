// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { mountFleetPolicy } from "./git-ops-fleet";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("shows reported host state and records drain and undo requests", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const fetcher = vi.spyOn(globalThis, "fetch");
  const fleetResponse = {
    always_drain_before_update: true,
    update_deadline_minutes: 90,
    max_request_deadline_minutes: 360,
    signal_policy_hash: "sha256:policy",
    hosts: [
      {
        host: "dell-jw22zc3",
        state: "draining",
        busy: 1,
        capacity: 24,
        queued: 2,
        drain: { owner: "operator", reason: "maintenance", expires_at: 1800 },
        deploy: { owner: "operator", step: "draining", ref: "abc123" },
      },
      {
        host: "dell-fsx3mn2",
        state: "offline",
        busy: null,
        capacity: null,
        queued: null,
        drain: null,
        deploy: null,
      },
    ],
  };
  fetcher
    .mockResolvedValueOnce(Response.json(fleetResponse))
    .mockResolvedValueOnce(
      Response.json({ id: "drain-request", expires_at: 1800 }, { status: 202 }),
    )
    .mockResolvedValueOnce(Response.json(fleetResponse))
    .mockResolvedValueOnce(Response.json({ id: "undo-request", expires_at: null }, { status: 202 }))
    .mockResolvedValueOnce(Response.json(fleetResponse));

  const panel = document.createElement("div");
  document.body.append(panel);
  mountFleetPolicy(panel);
  await vi.waitFor(() => {
    expect(panel.textContent).toContain("abc123");
  });
  expect(panel.textContent).toContain("Always drain before a host update");
  expect(panel.textContent).toContain("Drain owner · operator");
  expect(panel.textContent).toContain("Reason · maintenance");
  expect(panel.textContent).toContain("Offline");

  const form = panel.querySelector("form");
  const reason = form?.querySelector("input") ?? null;
  const action = form?.querySelectorAll("select")[1];
  const deadline = form?.querySelector<HTMLInputElement>('input[type="number"]') ?? null;
  if (form === null || reason === null || action === undefined || deadline === null)
    throw new Error("Missing request form");
  expect(deadline.value).toBe("90");
  reason.value = "kernel update";
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  // Drain requires explicit inline confirmation before POSTing.
  expect(fetcher).toHaveBeenCalledTimes(1);
  const confirmBtn = panel.querySelector<HTMLButtonElement>('[data-ops-action="confirm-drain"]');
  const cancelBtn = panel.querySelector<HTMLButtonElement>('[data-ops-action="cancel-drain"]');
  expect(confirmBtn).not.toBeNull();
  expect(cancelBtn).not.toBeNull();
  expect(panel.textContent).toContain(
    'Confirm draining dell-jw22zc3 (90m deadline · "kernel update")?',
  );
  cancelBtn?.click();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(panel.textContent).toContain("Drain request cancelled.");

  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(fetcher).toHaveBeenCalledTimes(1);
  confirmBtn?.click();
  await vi.waitFor(() => {
    expect(panel.textContent).toContain("drain-request");
  });
  expect(reason.value).toBe("");
  const drainCall = fetcher.mock.calls[1];
  expect(drainCall?.[0]).toBe("/api/git-ops/fleet/dell-jw22zc3/requests");
  expect(drainCall?.[1]?.method).toBe("POST");
  expect(drainCall?.[1]?.headers).toEqual({ "Content-Type": "application/json" });
  expect(drainCall?.[1]?.body).toBe(
    JSON.stringify({ action: "drain", reason: "kernel update", deadline_minutes: 90 }),
  );
  expect(drainCall?.[1]?.signal).toBeInstanceOf(AbortSignal);

  action.value = "undrain";
  action.dispatchEvent(new Event("change", { bubbles: true }));
  expect(deadline.disabled).toBe(true);
  reason.value = "update cancelled";
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    expect(panel.textContent).toContain("undo-request");
  });
  const undoCall = fetcher.mock.calls[3];
  expect(undoCall?.[0]).toBe("/api/git-ops/fleet/dell-jw22zc3/requests");
  expect(undoCall?.[1]?.method).toBe("POST");
  expect(undoCall?.[1]?.headers).toEqual({ "Content-Type": "application/json" });
  expect(undoCall?.[1]?.body).toBe(
    JSON.stringify({ action: "undrain", reason: "update cancelled" }),
  );
  expect(undoCall?.[1]?.signal).toBeInstanceOf(AbortSignal);
  expect(panel.querySelector("tbody")?.textContent).toContain("Draining");
  expect(panel.querySelector('[data-telemetry="fleet-deploy-mode"]')).toBeNull();
});

it("renders multi-lane atomic chips and safely handles partial nulls without printing null", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({
      always_drain_before_update: true,
      update_deadline_minutes: 90,
      max_request_deadline_minutes: 360,
      signal_policy_hash: "sha256:policy",
      hosts: [
        {
          host: "dell-fsx3mn2",
          state: "serving",
          busy: 19,
          capacity: 24,
          queued: 3,
          lanes: [
            { host: "dell-fsx3mn2", lane: "forge-ci", age_s: 9, busy: 14, max: 24, queued: 2 },
            { host: "dell-fsx3mn2", lane: "talos-hq", age_s: 9, busy: 5, max: 12, queued: 1 },
          ],
          drain: null,
          deploy: null,
        },
        {
          host: "dell-jw22zc3",
          state: "serving",
          busy: null,
          capacity: 24,
          queued: null,
          drain: null,
          deploy: null,
        },
      ],
    }),
  );

  const panel = document.createElement("div");
  document.body.append(panel);
  mountFleetPolicy(panel);
  await vi.waitFor(() => {
    expect(panel.querySelectorAll('[data-ops="lane-chip"]')).toHaveLength(2);
  });
  expect(panel.textContent).toContain("forge-ci");
  expect(panel.textContent).toContain("14/24 slots");
  expect(panel.textContent).toContain("talos-hq");
  expect(panel.textContent).toContain("5/12 slots");
  expect(panel.textContent).not.toContain("null/24");
  expect(panel.textContent).toContain("Unavailable");
});

it("renders autonomous deploy_mode status in fleet policy and omits when absent", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({
      always_drain_before_update: true,
      update_deadline_minutes: 90,
      max_request_deadline_minutes: 360,
      signal_policy_hash: "sha256:policy",
      hosts: [
        {
          host: "dell-jw22zc3",
          state: "draining",
          busy: 1,
          capacity: 24,
          queued: 0,
          drain: {
            owner: "forge-deploy-mode",
            reason: "waiting for 1 active job",
            expires_at: null,
          },
          deploy: { owner: "forge-deploy-mode", step: "draining", ref: "abcdef1234567" },
          deploy_mode: {
            phase: "draining",
            updated_at: 1_700_000_098,
            deploy_id: "dm-20261202-01",
            ref: "abcdef1234567",
            redeploy_mode: "warm",
            cold_reset_components: [],
            needs_reboot: true,
            held_external_drain: false,
            clear_probes: 1,
            switch_attempts: 0,
            rollback_attempts: 0,
            reason: "waiting for 1 active job",
            last_error: null,
            started_at: 1_700_000_040,
            completed_at: null,
          },
        },
        {
          host: "dell-fsx3mn2",
          state: "serving",
          busy: 0,
          capacity: 24,
          queued: 0,
          drain: null,
          deploy: null,
          deploy_mode: null,
        },
      ],
    }),
  );

  const panel = document.createElement("div");
  document.body.append(panel);
  mountFleetPolicy(panel);
  await vi.waitFor(() => {
    expect(panel.textContent).toContain("dm-20261202-01");
  });

  const rows = panel.querySelectorAll("tbody tr");
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toContain("Deploy mode · Draining");
  expect(rows[0]?.textContent).toContain("abcdef1234567");
  expect(rows[0]?.textContent).toContain("warm");
  expect(rows[0]?.textContent).toContain("Clear probes");
  expect(rows[0]?.textContent).toContain("Reboot required");
  expect(rows[0]?.textContent).toContain("Reason · waiting for 1 active job");
  // Synthesized drain/deploy markers are not duplicated alongside deploy_mode details
  expect(rows[0]?.textContent).not.toContain("Drain owner · forge-deploy-mode");
  expect(rows[1]?.querySelector('[data-telemetry="fleet-deploy-mode"]')).toBeNull();
});

it("renders compact disk janitor status and health red reasons on Fleet rows", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({
      always_drain_before_update: true,
      update_deadline_minutes: 90,
      max_request_deadline_minutes: 360,
      signal_policy_hash: "sha256:policy",
      hosts: [
        {
          host: "dell-jw22zc3",
          state: "serving",
          busy: 2,
          capacity: 24,
          queued: 0,
          drain: null,
          deploy: null,
          disk_janitor: {
            observed_at: 1_700_000_090,
            overall_state: "prune",
            dry_run: false,
            mounts: [
              {
                path: "/var/lib/containers",
                tier: "fast",
                fs_type: "xfs",
                present: true,
                state: "prune",
                used_pct: 88.2,
                target_pct: 75.0,
              },
            ],
            gates_squota: null,
            last_reclaim_bytes: {},
            total_reclaimed_bytes: 0,
            actions_count: 1,
            skipped_locked: 0,
            warnings: [],
            errors: [],
          },
          health_red_reasons: ["disk janitor prune: /var/lib/containers 88%/75%"],
        },
        {
          host: "dell-fsx3mn2",
          state: "serving",
          busy: 0,
          capacity: 24,
          queued: 0,
          drain: null,
          deploy: null,
          disk_janitor: null,
          health_red_reasons: [],
        },
      ],
    }),
  );

  const panel = document.createElement("div");
  document.body.append(panel);
  mountFleetPolicy(panel);
  await vi.waitFor(() => {
    expect(panel.querySelector('[data-telemetry="fleet-disk-janitor"]')).not.toBeNull();
  });
  const rows = panel.querySelectorAll("tbody tr");
  expect(rows[0]?.querySelector('[data-telemetry="fleet-disk-janitor"]')?.textContent).toContain(
    "Janitor · Prune",
  );
  expect(rows[0]?.querySelector('[data-testid="fleet-health-red"]')?.textContent).toContain(
    "disk janitor prune: /var/lib/containers 88%/75%",
  );
  expect(rows[1]?.querySelector('[data-telemetry="fleet-disk-janitor"]')).toBeNull();
  expect(rows[1]?.querySelector('[data-testid="fleet-health-red"]')).toBeNull();
});

it("renders config drift banner and dispatcher telemetry (holds, materialize, live drift, quotas) on Fleet", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({
      always_drain_before_update: true,
      update_deadline_minutes: 90,
      max_request_deadline_minutes: 360,
      signal_policy_hash: "sha256:11111111",
      config_drift: {
        revisions: { "dell-jw22zc3": "rev-aaa", "dell-fsx3mn2": "rev-bbb" },
        policy_hashes: { "dell-jw22zc3": "sha256:11111111", "dell-fsx3mn2": "sha256:22222222" },
        knob_hashes: { "dell-jw22zc3": "sha256:aaaa", "dell-fsx3mn2": "sha256:bbbb" },
        revision_drift: true,
        policy_hash_drift: true,
        knob_hash_drift: true,
      },
      hosts: [
        {
          host: "dell-jw22zc3",
          state: "serving",
          busy: 2,
          capacity: 24,
          queued: 0,
          drain: null,
          deploy: null,
          dispatcher_telemetry: {
            observed_at: 1_700_000_095,
            gh_runner_revision: "rev-aaa",
            policy_hash: "sha256:11111111",
            knob_hash: "sha256:aaaa",
            holds: [
              {
                lane: "forge-ci",
                kind: "memory",
                reason: "memory pressure",
                started_at: 1_700_000_000,
                deadline: 1_700_000_300,
              },
            ],
            host_hold_reason: "janitor emergency",
            lane_hold_reasons: { "forge-ci": "memory pressure" },
            materialize: [
              {
                base: "rust/gen-42",
                state: "failed",
                started_at: 1_700_000_050,
                elapsed_s: 600,
                timeout_s: 600,
                attempts: 2,
                last_error: "timed out",
              },
            ],
            live_drift: {
              counts: { not_applied: 2, unmanaged: 0, pending_reboot: 1 },
              enforce: true,
            },
            project_quotas: {
              timestamp: 1_700_000_080,
              fs_type: "xfs",
              projects: {
                containers: {
                  id: 1001,
                  used_bytes: 120 * 1024 ** 3,
                  limit_bytes: 400 * 1024 ** 3,
                },
              },
            },
          },
          health_red_reasons: [
            "materialize failed: rust/gen-42 (attempts=2): timed out",
            "live drift: not_applied=2, pending_reboot=1",
          ],
        },
        {
          host: "dell-fsx3mn2",
          state: "serving",
          busy: 0,
          capacity: 24,
          queued: 0,
          drain: null,
          deploy: null,
          dispatcher_telemetry: null,
          health_red_reasons: [],
        },
      ],
    }),
  );

  const panel = document.createElement("div");
  document.body.append(panel);
  mountFleetPolicy(panel);
  await vi.waitFor(() => {
    expect(panel.querySelector('[data-testid="fleet-config-drift"]')).not.toBeNull();
  });
  expect(panel.querySelector('[data-testid="fleet-config-drift"]')?.textContent).toContain(
    "revision",
  );
  const rows = panel.querySelectorAll("tbody tr");
  expect(rows[0]?.querySelector('[data-testid="fleet-holds"]')?.textContent).toContain(
    "janitor emergency",
  );
  expect(rows[0]?.querySelector('[data-testid="fleet-materialize"]')?.textContent).toContain(
    "rust/gen-42",
  );
  expect(rows[0]?.querySelector('[data-testid="fleet-live-drift"]')?.textContent).toContain(
    "not_applied=2",
  );
  expect(rows[0]?.querySelector('[data-testid="fleet-versions"]')?.textContent).toContain(
    "rev-aaa",
  );
  expect(rows[0]?.querySelector('[data-testid="fleet-project-quotas"]')?.textContent).toContain(
    "containers",
  );
  expect(rows[1]?.querySelector('[data-testid="fleet-holds"]')).toBeNull();
});
