import { expect, test } from "@playwright/test";

test("a confirmed completion is labeled before the running list collapses", async ({ page }) => {
  const now = 1_800_000_000;
  const runner = {
    id: 1,
    run_id: 100,
    repo: "forge-ci/soldr",
    workflow: "CI",
    name: "compile",
    branch: "main",
    conclusion: null,
    runner_name: "dell-jw22zc3-dyn-forge-ci-7",
    runner: null,
    placement: "Dell",
    html_url: null,
    head_sha: null,
    actor: null,
    pr_number: null,
    labels: [],
    ref: "main",
    state: "running",
    host: "dell-jw22zc3",
    stale: false,
    completed_at: null,
    waited_s: 10,
    runtime_s: 100,
    typical_s: null,
    steps: [],
  };
  let completed = false;
  await page.clock.install({ time: now * 1000 });
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: [] }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now, hosts: {} } }),
  );
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({
      json: {
        now,
        observed_at: now,
        hosts: [],
        repositories: ["forge-ci/soldr"],
        limited_repositories: [],
        host_options: ["dell-jw22zc3"],
        jobs: [...(completed ? [] : [runner]), { ...runner, id: 2, name: "pack", runtime_s: 90 }],
        completions: completed ? [{ repo: runner.repo, id: runner.id, conclusion: "success" }] : [],
        summary: {
          running: completed ? 1 : 2,
          dell: completed ? 1 : 2,
          hosted: 0,
          queued: 0,
          oldest_wait_s: null,
          wait_p50_s: null,
          wait_p95_s: null,
          over_typical: 0,
          failed: 0,
          finished: completed ? 1 : 0,
        },
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("tab", { name: "Git Ops", exact: true }).click();
  const finishing = page.getByRole("row", { name: /compile/ });
  const remaining = page.getByRole("row", { name: /pack/ });
  await expect(finishing).toBeVisible();
  const before = await remaining.evaluate((row) => row.getBoundingClientRect().top + scrollY);

  completed = true;
  await page.clock.fastForward(12_000);
  await expect(finishing.getByText("Completed")).toBeVisible();
  await expect(finishing).toHaveClass(/ops-job-success/);
  expect(await remaining.evaluate((row) => row.getBoundingClientRect().top + scrollY)).toBe(before);

  await page.clock.fastForward(950);
  const midway = await remaining.evaluate((row) => {
    const animations = row.closest("tbody")?.getAnimations({ subtree: true }) ?? [];
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = Number(animation.effect?.getTiming().duration) / 2;
    }
    return row.getBoundingClientRect().top + scrollY;
  });
  expect(midway).toBeLessThan(before);
  await remaining.evaluate((row) => {
    for (const animation of row.closest("tbody")?.getAnimations({ subtree: true }) ?? []) {
      animation.finish();
    }
  });
  await expect(finishing).toHaveCount(0);
  expect(await remaining.evaluate((row) => row.getBoundingClientRect().top + scrollY)).toBeLessThan(
    midway,
  );
});
