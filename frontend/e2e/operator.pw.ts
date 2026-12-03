import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("shows active routing drift and audit attribution, then marks expiry", async ({ page }) => {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  await page.clock.install({ time: now });
  await page.route("**/api/artifacts/status", async (route) =>
    route.fulfill({
      json: {
        configured: false,
        reachable: false,
        error: null,
        service_url: null,
        status: "unconfigured",
        alerts: [],
        fetched_at: 0,
      },
    }),
  );
  await page.route("**/api/operator/policy", async (route) =>
    route.fulfill({
      json: {
        base: "a".repeat(40),
        source: "hosts: []\n",
        expected_hash: "sha256:expected",
        signal_hash: "sha256:running",
      },
    }),
  );
  await page.route("**/api/operator/toggles", async (route) =>
    route.fulfill({
      json: {
        entries: [
          {
            id: 1,
            kind: "force_hosted",
            repo: "forge-ci/example",
            lane: "",
            enabled: true,
            active: true,
            actor: "github:42",
            reason: "Dell maintenance",
            created_ms: now,
            expires_ms: now + 60_000,
          },
        ],
        next_before: null,
      },
    }),
  );

  await page.goto("/v2/operator");
  await expect(page.getByText("Signal policy hash differs from GitHub")).toBeVisible();
  const drift = page.getByRole("region", { name: "Active routing overrides" });
  await expect(drift.getByText(/force hosted.*forge-ci\/example/i)).toBeVisible();
  await expect(page.getByText(/github:42.*Dell maintenance/)).toBeVisible();
  await page.clock.fastForward(61_000);
  await expect(drift.getByText("No active overrides in the loaded audit.")).toBeVisible();
});

test("shows field errors and opens a draft after a valid preview", async ({ page }) => {
  await page.route("**/api/artifacts/status", async (route) =>
    route.fulfill({
      json: {
        configured: false,
        reachable: false,
        error: null,
        service_url: null,
        status: "unconfigured",
        alerts: [],
        fetched_at: 0,
      },
    }),
  );
  await page.route("**/api/operator/toggles", async (route) =>
    route.fulfill({ json: { entries: [], next_before: null } }),
  );
  await page.route("**/api/operator/policy", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        json: {
          base: "a".repeat(40),
          source: "lane_cap: 2\n",
          expected_hash: "sha256:expected",
          signal_hash: null,
        },
      });
      return;
    }
    const rawEdit: unknown = route.request().postDataJSON();
    const editRecord = typeof rawEdit === "object" && rawEdit !== null ? rawEdit : {};
    const source =
      "source" in editRecord && typeof editRecord.source === "string" ? editRecord.source : "";
    const publish = "publish" in editRecord && editRecord.publish === true;
    if (source.includes("-1")) {
      await route.fulfill({
        status: 422,
        json: { detail: [{ loc: ["body", "lane_cap"], msg: "Must be at least zero" }] },
      });
      return;
    }
    await route.fulfill({
      json: {
        diff: "-lane_cap: 2\n+lane_cap: 3",
        url: publish ? "https://github.com/forge-ci/gh-runner/pull/1" : undefined,
      },
    });
  });
  await page.goto("/v2/operator");
  const policy = page.getByLabel("Policy YAML");
  const preview = page.getByRole("button", { name: "Validate and preview diff" });
  const publish = page.getByRole("button", { name: "Open draft pull request" });
  await policy.fill("lane_cap: -1");
  await preview.click();
  await expect(page.getByText("lane_cap — Must be at least zero")).toBeVisible();
  await expect(publish).toBeHidden();
  await policy.fill("lane_cap: 3");
  await preview.click();
  await expect(page.getByText("+lane_cap: 3", { exact: false })).toBeVisible();
  await publish.click();
  await expect(
    page.getByRole("link", { name: "View draft pull request on GitHub" }),
  ).toHaveAttribute("href", "https://github.com/forge-ci/gh-runner/pull/1");
});

test("runs artifact cache janitor dry-run and confirmed live sweep", async ({ page }) => {
  await page.route("**/api/operator/toggles", async (route) =>
    route.fulfill({ json: { entries: [], next_before: null } }),
  );
  await page.route("**/api/operator/policy", async (route) =>
    route.fulfill({
      json: {
        base: "a".repeat(40),
        source: "hosts: []\n",
        expected_hash: "sha256:expected",
        signal_hash: "sha256:expected",
      },
    }),
  );
  await page.route("**/api/artifacts/status", async (route) =>
    route.fulfill({
      json: {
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
      },
    }),
  );
  const requests: boolean[] = [];
  await page.route("**/api/operator/artifacts/janitor", async (route) => {
    const rawBody: unknown = route.request().postDataJSON();
    const dryRun =
      typeof rawBody === "object" &&
      rawBody !== null &&
      "dry_run" in rawBody &&
      rawBody.dry_run === true;
    requests.push(dryRun);
    await route.fulfill({
      json: {
        dry_run: dryRun,
        r2_objects_scanned: 120,
        r2_expired_deleted: 14,
        r2_budget_evicted: 5,
        spools_unlinked: 3,
        warnings: dryRun ? ["1 spool active"] : [],
      },
    });
  });

  await page.goto("/v2/operator");
  const janitor = page.getByRole("region", { name: "Artifact Cache Janitor" });
  await expect(janitor.getByText(/Status: online/)).toBeVisible();

  await janitor.getByRole("button", { name: "Dry-Run Sweep" }).click();
  await expect(janitor.getByText("Dry-run sweep completed (no objects deleted).")).toBeVisible();
  await expect(janitor.getByText("120")).toBeVisible();
  await expect(janitor.getByText("1 spool active")).toBeVisible();

  await janitor.getByRole("button", { name: "Run Sweep", exact: true }).click();
  await expect(janitor.getByText(/Confirm live janitor sweep/)).toBeVisible();
  await janitor.getByRole("button", { name: "Confirm live sweep" }).click();
  await expect(janitor.getByText("Live janitor sweep completed.")).toBeVisible();
  expect(requests).toEqual([true, false]);

  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);
});
