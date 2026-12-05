import { expect, test, type Locator } from "@playwright/test";

import type { components } from "../src/generated/api-types";
import { assertDesktopAndMobileInvariants, attachConsoleErrorGuard } from "./helpers/invariants";

type FleetPolicyMock = components["schemas"]["FleetPolicy"];
type GitOpsFeedMock = components["schemas"]["GitOpsFeed"];
type JobsFeedMock = components["schemas"]["JobsFeed"];

test("groups jobs by org with one-liner headers, enhanced 5-col rows, mobile cards, and 0 Axe violations", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  const now = 1_800_000_000;
  let jobsRequests = 0;
  await page.addInitScript(() => {
    class NoopEventSource extends EventTarget {
      close(): void {
        return undefined;
      }
    }
    Object.defineProperty(window, "EventSource", { value: NoopEventSource });
  });
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/artifacts/status", async (route) =>
    route.fulfill({
      json: {
        configured: false,
        reachable: false,
        error: null,
        service_url: null,
        status: "unconfigured",
        alerts: [],
        fetched_at: now,
      },
    }),
  );
  await page.route("**/api/attestation-stats", async (route) =>
    route.fulfill({
      json: {
        version: 1,
        start_unix_ms: (now - 86400) * 1000,
        end_unix_ms: now * 1000,
        completed: 0,
        succeeded: 0,
        failed: 0,
        worker_ms: { p50: null, p95: null },
        command_ms: { p50: null, p95: null },
        publication_ms: { p50: null, p95: null },
        lock_ms: { p50: null, p95: null },
        preparation_ms: { p50: null, p95: null },
        postprocessing_ms: { p50: null, p95: null },
        recent: [],
      },
    }),
  );
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: [] }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now, hosts: {} } }),
  );
  const fleetMock: FleetPolicyMock = {
    always_drain_before_update: true,
    update_deadline_minutes: 90,
    max_request_deadline_minutes: 360,
    signal_policy_hash: "sha256:test",
    hosts: [
      {
        host: "dell-fsx3mn2",
        state: "serving",
        busy: 19,
        capacity: 24,
        queued: 1,
        lanes: [
          {
            host: "dell-fsx3mn2",
            lane: "forge-ci",
            age_s: 12,
            busy: 14,
            starting: 0,
            max: 24,
            queued: 1,
          },
          {
            host: "dell-fsx3mn2",
            lane: "talos-hq",
            age_s: 12,
            busy: 5,
            starting: 0,
            max: 12,
            queued: 0,
          },
        ],
        drain: null,
        deploy: null,
      },
    ],
  };
  await page.route("**/api/git-ops/fleet**", async (route) => route.fulfill({ json: fleetMock }));
  const auditMock: GitOpsFeedMock = {
    now,
    actions: {
      observed_at: now - 8,
      repositories: [
        {
          name: "forge-ci/soldr",
          observed_at: now - 8,
          partial: false,
          jobs: [],
        },
      ],
    },
    runner_events: [
      {
        id: "ev-1",
        host: "dell-fsx3mn2",
        repo: "forge-ci/soldr",
        runner: "dyn-forge-ci-11",
        job: "Linux x64",
        phase: "started",
        result: null,
        observed_at: now - 100,
      },
    ],
  };
  await page.route("**/api/git-ops", async (route) => route.fulfill({ json: auditMock }));
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    jobsRequests += 1;
    const jobsMock: JobsFeedMock = {
      now,
      observed_at: now - 8,
      repositories: ["forge-ci/soldr", "talos-hq/clud"],
      limited_repositories: [],
      host_options: ["dell-fsx3mn2", "dell-jw22zc3"],
      completions: [],
      hosts: [
        {
          host: "dell-fsx3mn2",
          lane: "forge-ci",
          age_s: 12,
          busy: 14,
          starting: 2,
          max: 24,
          queued: 1,
          hold: null,
        },
        {
          host: "dell-jw22zc3",
          lane: "forge-ci",
          age_s: 12,
          busy: 0,
          starting: 0,
          max: 24,
          queued: 0,
          hold: { reason: "drain", age_s: 600 },
        },
        {
          host: "dell-fsx3mn2",
          lane: "talos-hq",
          age_s: 12,
          busy: 5,
          starting: 0,
          max: 12,
          queued: 0,
          hold: null,
        },
      ],
      summary: {
        running: 2,
        dell: 2,
        hosted: 0,
        other: 0,
        queued: 1,
        stale_running: 0,
        stale_queued: 0,
        oldest_wait_s: 95,
        wait_p50_s: 15,
        wait_p95_s: 95,
        runtime_p50_s: 900,
        runtime_p95_s: 2100,
        over_typical: 1,
        failed: 0,
        finished: 20,
      },
      jobs: [
        {
          id: 1,
          run_id: 101,
          attempt: 1,
          repo: "forge-ci/soldr",
          workflow: "CI",
          title: "CI",
          name: "Linux x64",
          branch: "main",
          status: "in_progress",
          conclusion: null,
          runner_name: "dell-fsx3mn2-dyn-forge-ci-11",
          runner: null,
          placement: "Dell",
          html_url: null,
          head_sha: "abcdef123456",
          actor: "niteris",
          pr_number: 4557,
          labels: ["forge-pool"],
          created_at: now - 2735,
          started_at: now - 2640,
          ref: "pr",
          state: "running",
          host: "dell-fsx3mn2",
          slot: "forge-ci-11",
          stale: false,
          completed_at: null,
          waited_s: 95,
          runtime_s: 2640,
          typical_s: 1080,
          p95_s: 2100,
          baseline_samples: 18,
          eta: {
            basis: "step_profile",
            confidence: "high",
            remaining_p50_s: 840,
            remaining_p95_s: 1100,
            finish_at_p50: now + 840,
            finish_at_p95: now + 1100,
            matched_steps: 2,
            total_remaining_steps: 2,
            samples: 18,
          },
          steps: [
            ["Checkout", "completed", "success"],
            ["Run prescribed host tests", "in_progress", null],
            ["Upload", "queued", null],
          ],
        },
        {
          id: 2,
          run_id: 102,
          attempt: 1,
          repo: "forge-ci/soldr",
          workflow: "CI",
          title: "CI",
          name: "Cache janitor",
          branch: "main",
          status: "queued",
          conclusion: null,
          runner_name: null,
          runner: null,
          placement: "Unassigned",
          html_url: null,
          head_sha: "11223344",
          actor: "ci-bot",
          pr_number: null,
          labels: ["self-hosted", "forge-pool", "extra-label"],
          created_at: now - 95,
          started_at: null,
          ref: "main",
          state: "queued",
          host: "Unassigned",
          slot: null,
          stale: false,
          completed_at: null,
          waited_s: 95,
          runtime_s: null,
          typical_s: 300,
          p95_s: 480,
          baseline_samples: 8,
          eta: {
            basis: "queue_plus_job",
            confidence: "medium",
            remaining_p50_s: 420,
            remaining_p95_s: 600,
            finish_at_p50: now + 420,
            finish_at_p95: now + 600,
            queue_wait_p50_s: 120,
            matched_steps: 0,
            total_remaining_steps: 0,
            samples: 8,
          },
          steps: [],
        },
        {
          id: 3,
          run_id: 103,
          attempt: 1,
          repo: "talos-hq/clud",
          workflow: "CI",
          title: "CI",
          name: "Test workspace",
          branch: "main",
          status: "in_progress",
          conclusion: null,
          runner_name: "dell-fsx3mn2-dyn-talos-hq-3",
          runner: null,
          placement: "Dell",
          html_url: null,
          head_sha: "99887766",
          actor: "zackees",
          pr_number: null,
          labels: ["clud-linux-x64"],
          created_at: now - 430,
          started_at: now - 420,
          ref: "main",
          state: "running",
          host: "dell-fsx3mn2",
          slot: "talos-hq-3",
          stale: false,
          completed_at: null,
          waited_s: 10,
          runtime_s: 420,
          typical_s: 600,
          p95_s: 1020,
          baseline_samples: 12,
          eta: null,
          steps: [
            ["Checkout", "completed", "success"],
            ["cargo test", "in_progress", null],
          ],
        },
      ],
    };
    return route.fulfill({ json: jobsMock });
  });

  await page.goto("/");
  await page.getByRole("tab", { name: "GitOps", exact: true }).click();

  // By host groups running jobs by host, organization, and repository.
  const hostGroup = page.locator('[class*="ops-host-group"]').first();
  const hostToggle = hostGroup.getByRole("button", { name: /dell-fsx3mn2/ });
  await expect(hostToggle).toHaveAttribute("aria-expanded", "true");
  const orgSubheads = hostGroup.locator("tbody tr[data-host-org]");
  await expect(orgSubheads).toHaveCount(2);
  await expect(orgSubheads.first()).toContainText("forge-ci");
  await expect(orgSubheads.nth(1)).toContainText("talos-hq");
  const indentedRows = hostGroup.locator("tbody tr[data-parent-repo]");
  await expect(indentedRows).toHaveCount(2);
  // Second expansion level: org sub-groups start collapsed, so job rows stay hidden.
  await expect(indentedRows.first()).toBeHidden();
  const forgeToggle = orgSubheads.first().locator('[data-ops-action="org-subgroup-toggle"]');
  await expect(forgeToggle).toHaveAttribute("aria-expanded", "false");
  await forgeToggle.click();
  await expect(forgeToggle).toHaveAttribute("aria-expanded", "true");
  // Third level: repo sub-groups are visible but still collapsed.
  const repoToggle = hostGroup.locator('[data-ops-action="repo-subgroup-toggle"]').first();
  await expect(repoToggle).toBeVisible();
  await expect(repoToggle).toHaveAttribute("aria-expanded", "false");
  await expect(indentedRows.first()).toBeHidden();
  await repoToggle.click();
  await expect(indentedRows.first()).toBeVisible();
  const left = (locator: Locator): Promise<number> =>
    locator.evaluate((el) => el.getBoundingClientRect().left);
  const clickRightSide = async (row: Locator): Promise<void> => {
    await row.scrollIntoViewIfNeeded();
    const bounds = await row.boundingBox();
    if (bounds === null) throw new Error("Expected a visible group header");
    await page.mouse.click(bounds.x + bounds.width - 8, bounds.y + bounds.height / 2);
  };
  const contentLeft = (button: Locator): Promise<number> =>
    button.evaluate(
      (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft),
    );
  const hostIdentity = hostGroup.locator('[class*="ops-host-identity"]');
  const jobContent = indentedRows.first().locator('td[data-col="job"] > :first-child');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const [host, org, repo, job] = await Promise.all([
      left(hostIdentity),
      contentLeft(forgeToggle),
      contentLeft(repoToggle),
      left(jobContent),
    ]);
    expect(org - host).toBeCloseTo(16);
    expect(repo - org).toBeCloseTo(16);
    expect(job - repo).toBeCloseTo(16);

    await clickRightSide(repoToggle.locator("xpath=ancestor::tr"));
    await expect(repoToggle).toHaveAttribute("aria-expanded", "false");
    await expect(indentedRows.first()).toBeHidden();
    await repoToggle.press("Enter");
    await expect(repoToggle).toHaveAttribute("aria-expanded", "true");

    await clickRightSide(orgSubheads.first());
    await expect(forgeToggle).toHaveAttribute("aria-expanded", "false");
    await expect(repoToggle).toBeHidden();
    await expect(indentedRows.first()).toBeHidden();
    await forgeToggle.press("Enter");
    await expect(forgeToggle).toHaveAttribute("aria-expanded", "true");
    await expect(indentedRows.first()).toBeVisible();

    await clickRightSide(hostToggle);
    await expect(hostToggle).toHaveAttribute("aria-expanded", "false");
    await expect(forgeToggle).toBeHidden();
    await hostToggle.press("Space");
    await expect(hostToggle).toHaveAttribute("aria-expanded", "true");
    await expect(indentedRows.first()).toBeVisible();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(indentedRows.first()).toContainText("soldr");
  await expect(indentedRows.nth(1)).toBeHidden();

  // Switching to Org mode requires zero extra API fetches and persists #gitops?group=org.
  // Updates are paused around the check: the 10s jobs poll runs on real time, and on a slow
  // machine it can land between the click and the assertion. A filter change fetches even
  // while paused, so a fetch caused by the switch would still be counted.
  await page.getByRole("button", { name: "Pause updates" }).click();
  const beforeSwitch = jobsRequests;
  await page.getByRole("button", { name: "By org", exact: true }).click();
  expect(jobsRequests).toBe(beforeSwitch);
  await page.getByRole("button", { name: "Resume updates" }).click();
  expect(page.url()).toContain("#gitops?group=org");

  const orgGroups = page.locator('[class*="ops-org-group"]');
  await expect(orgGroups).toHaveCount(2);

  // Collapsed by default on multi-org active view, with one-liner desktop headers.
  await expect(orgGroups.first()).not.toHaveAttribute("open", "");
  const firstSummary = orgGroups.first().locator('[class*="ops-org-summary"]');
  await expect(firstSummary).toContainText("forge-ci");
  await expect(firstSummary).toContainText("14/24");
  await expect(firstSummary).toContainText("draining");
  await expect(firstSummary).toContainText("1 slow");
  await expect(firstSummary).toContainText("~14m left");

  // Click org summary to expand and verify enhanced 5-column rows.
  await firstSummary.click();
  await expect(orgGroups.first()).toHaveAttribute("open", "");
  const rows = orgGroups.first().locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Queued");
  await expect(rows.first()).toContainText("~2m wait + ~5m run");
  await expect(rows.nth(1)).toContainText("soldr");
  await expect(rows.nth(1)).toContainText("2/3");
  await expect(rows.nth(1)).toContainText("~14m left");

  // Manually expanding all org groups updates Expand all -> Collapse all immediately.
  await expect(page.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();
  await orgGroups.nth(1).locator('[class*="ops-org-summary"]').click();
  await expect(orgGroups.nth(1)).toHaveAttribute("open", "");
  await expect(page.getByRole("button", { name: "Collapse all", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Collapse all", exact: true }).click();
  await expect(orgGroups.first()).not.toHaveAttribute("open", "");
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(orgGroups.nth(1)).toHaveAttribute("open", "");

  // Switching back to Host mode returns cleanly to default #gitops and keeps toggle visible on Queued.
  await page.getByRole("button", { name: "By host", exact: true }).click();
  expect(page.url()).not.toContain("group=org");
  await page.getByRole("button", { name: /^Queued / }).click();
  await expect(page.getByRole("button", { name: "By org", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();

  // Desktop 1280px + Mobile 390px invariants (Axe light & dark + zero overflow) across all 3 GitOps sub-tabs.
  await assertDesktopAndMobileInvariants(page, '[class*="git-ops"]', "GitOps Jobs");

  await page.setViewportSize({ width: 1280, height: 800 });
  const subtabs = page.getByRole("tablist", { name: "GitOps views" });
  await subtabs.getByRole("tab", { name: "Fleet policy", exact: true }).click();
  await expect(page.locator("#panel-gitops-hosts")).toContainText("dell-fsx3mn2");
  await assertDesktopAndMobileInvariants(page, '[class*="git-ops"]', "GitOps Fleet policy");

  await page.setViewportSize({ width: 1280, height: 800 });
  await subtabs.getByRole("tab", { name: "Audit", exact: true }).click();
  await expect(page.locator("#panel-gitops-audit")).toContainText("forge-ci/soldr");
  await assertDesktopAndMobileInvariants(page, '[class*="git-ops"]', "GitOps Audit");

  guard.assertNoErrors();
});
