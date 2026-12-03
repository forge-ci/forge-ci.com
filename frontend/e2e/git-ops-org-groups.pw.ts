import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("groups jobs by org with one-liner headers, enhanced 5-col rows, mobile cards, and 0 Axe violations", async ({
  page,
}) => {
  const now = 1_800_000_000;
  let jobsRequests = 0;
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: [] }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now, hosts: {} } }),
  );
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    jobsRequests += 1;
    return route.fulfill({
      json: {
        now,
        observed_at: now - 8,
        repositories: ["forge-ci/soldr", "talos-hq/clud"],
        limited_repositories: [],
        host_options: ["dell-fsx3mn2", "dell-jw22zc3"],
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
        completions: [],
        jobs: [
          {
            id: 1,
            run_id: 101,
            repo: "forge-ci/soldr",
            workflow: "CI",
            name: "Linux x64",
            branch: "main",
            conclusion: null,
            runner_name: "dell-fsx3mn2-dyn-forge-ci-11",
            runner: null,
            placement: "Dell",
            html_url: null,
            head_sha: "abcdef123456",
            actor: "niteris",
            pr_number: 4557,
            labels: ["forge-pool"],
            ref: "pr",
            state: "running",
            host: "dell-fsx3mn2",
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
            repo: "forge-ci/soldr",
            workflow: "CI",
            name: "Cache janitor",
            branch: "main",
            conclusion: null,
            runner_name: null,
            runner: null,
            placement: "Unassigned",
            html_url: null,
            head_sha: "11223344",
            actor: "ci-bot",
            pr_number: null,
            labels: ["self-hosted", "forge-pool", "extra-label"],
            ref: "main",
            state: "queued",
            host: "Unassigned",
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
              samples: 8,
            },
            steps: [],
          },
          {
            id: 3,
            run_id: 103,
            repo: "talos-hq/clud",
            workflow: "CI",
            name: "Test workspace",
            branch: "main",
            conclusion: null,
            runner_name: "dell-fsx3mn2-dyn-talos-hq-3",
            runner: null,
            placement: "Dell",
            html_url: null,
            head_sha: "99887766",
            actor: "zackees",
            pr_number: null,
            labels: ["clud-linux-x64"],
            ref: "main",
            state: "running",
            host: "dell-fsx3mn2",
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
      },
    });
  });

  await page.goto("/");
  await page.getByRole("tab", { name: "GitOps", exact: true }).click();

  const orgGroups = page.locator(".ops-org-group");
  await expect(orgGroups).toHaveCount(2);

  // Collapsed by default on multi-org active view, with one-liner desktop headers.
  await expect(orgGroups.first()).not.toHaveAttribute("open", "");
  const firstSummary = orgGroups.first().locator(".ops-org-summary");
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

  // Switching to Host mode requires zero extra API fetches and persists ?group=host.
  const beforeSwitch = jobsRequests;
  await page.getByRole("button", { name: "By host", exact: true }).click();
  expect(jobsRequests).toBe(beforeSwitch);
  expect(page.url()).toContain("group=host");

  // Back to Org mode + Expand all.
  await page.getByRole("button", { name: "By org", exact: true }).click();
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(orgGroups.nth(1)).toHaveAttribute("open", "");

  // Axe accessibility check in light & dark modes on desktop.
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const results = await new AxeBuilder({ page }).include(".git-ops").analyze();
    expect(results.violations).toEqual([]);
  }

  // Mobile 390px: zero horizontal overflow and responsive grid cards.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(0);
});
