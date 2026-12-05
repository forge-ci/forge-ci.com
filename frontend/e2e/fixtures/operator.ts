import type { Page } from "@playwright/test";

/** The moment the operator fixtures are relative to. */
export const OPERATOR_NOW_MS = Date.UTC(2026, 10, 30, 12, 0, 0);

export const artifactsUnconfigured = {
  configured: false,
  reachable: false,
  error: null,
  service_url: null,
  status: "unconfigured",
  alerts: [],
  fetched_at: 0,
};

export const artifactsOnline = {
  configured: true,
  reachable: true,
  error: null,
  service_url: "https://artifacts.forge-ci.com",
  status: "online",
  spool_disk_total_bytes: 10_000_000_000,
  spool_disk_used_bytes: 2_500_000_000,
  spool_utilization_pct: 25,
  max_r2_bytes: 8 * 1024 ** 3,
  r2_bytes_used: 2 * 1024 ** 3,
  alerts: [],
  fetched_at: 1_700_000_000,
};

export const policy = {
  base: "a".repeat(40),
  source: "hosts: []\n",
  expected_hash: "sha256:expected",
  signal_hash: "sha256:running",
};

export const forceHosted = {
  id: 1,
  kind: "force_hosted",
  repo: "forge-ci/example",
  lane: "",
  enabled: true,
  active: true,
  actor: "github:42",
  reason: "Dell maintenance",
  created_ms: OPERATOR_NOW_MS,
  expires_ms: OPERATOR_NOW_MS + 60_000,
};

export const auditEntries = [
  { ...forceHosted, id: 3, lane: "obs-rust", expires_ms: OPERATOR_NOW_MS + 45 * 60_000 },
  {
    ...forceHosted,
    id: 2,
    kind: "drain",
    repo: "",
    actor: "github:7",
    reason: "Kernel update on both Dells",
    created_ms: OPERATOR_NOW_MS - 3_600_000,
    expires_ms: OPERATOR_NOW_MS + 30_000,
  },
  {
    ...forceHosted,
    id: 1,
    enabled: false,
    active: false,
    reason: "Maintenance finished",
    created_ms: OPERATOR_NOW_MS - 86_400_000,
    expires_ms: OPERATOR_NOW_MS - 82_800_000,
  },
];

export const janitorResult = {
  r2_objects_scanned: 120,
  r2_expired_deleted: 14,
  r2_budget_evicted: 5,
  spools_unlinked: 3,
};

/** Route the three reads the operator console makes when it opens. */
export async function operatorRoutes(
  page: Page,
  options: {
    readonly artifacts?: object;
    readonly policy?: object;
    readonly entries?: readonly object[];
    readonly nextBefore?: number | null;
  } = {},
): Promise<void> {
  await page.route("**/api/artifacts/status", (route) =>
    route.fulfill({ json: options.artifacts ?? artifactsUnconfigured }),
  );
  await page.route("**/api/operator/policy", (route) =>
    route.fulfill({ json: options.policy ?? policy }),
  );
  await page.route("**/api/operator/toggles", (route) =>
    route.fulfill({
      json: { entries: options.entries ?? [], next_before: options.nextBefore ?? null },
    }),
  );
}
