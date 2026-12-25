import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import type { components } from "../src/generated/api-types";
import { mockJsonOnlyHistory } from "./helpers/telemetry";

type JobsFeedMock = components["schemas"]["JobsFeed"];
type LiveJobMock = components["schemas"]["LiveJob"];

async function loadJobs(page: Page, mode: "arrival" | "completion"): Promise<() => void> {
  const now = 1_800_000_000;
  const runner: LiveJobMock = {
    id: 1,
    run_id: 100,
    attempt: 1,
    repo: "forge-ci/soldr",
    workflow: "CI",
    title: "CI",
    name: "compile",
    branch: "main",
    status: "in_progress",
    conclusion: null,
    runner_name: "dell-jw22zc3-dyn-forge-ci-7",
    runner: null,
    placement: "Dell",
    html_url: null,
    head_sha: null,
    actor: null,
    pr_number: null,
    labels: [],
    created_at: now - 110,
    started_at: now - 100,
    ref: "main",
    state: "running",
    host: "dell-jw22zc3",
    slot: "forge-ci-7",
    stale: false,
    completed_at: null,
    waited_s: 10,
    runtime_s: 100,
    typical_s: null,
    baseline_samples: 0,
    steps: [],
  };
  let changed = false;
  // Stop the page clock: its timers fire only when a test moves it, however slow the
  // machine is.
  await page.clock.install({ time: (now - 60) * 1000 });
  await page.clock.pauseAt(now * 1000);
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await mockJsonOnlyHistory(page);
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: [] }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now, hosts: {} } }),
  );
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    const hasCompile = mode === "arrival" ? changed : !changed;
    const completed = mode === "completion" && changed;
    const payload: JobsFeedMock = {
      now,
      observed_at: now,
      hosts: [],
      repositories: ["forge-ci/soldr"],
      limited_repositories: [],
      host_options: ["dell-jw22zc3"],
      jobs: [...(hasCompile ? [runner] : []), { ...runner, id: 2, name: "pack", runtime_s: 90 }],
      completions: completed ? [{ repo: runner.repo, id: runner.id, conclusion: "success" }] : [],
      summary: {
        running: hasCompile ? 2 : 1,
        dell: hasCompile ? 2 : 1,
        hosted: 0,
        other: 0,
        queued: 0,
        stale_running: 0,
        stale_queued: 0,
        oldest_wait_s: null,
        wait_p50_s: null,
        wait_p95_s: null,
        over_typical: 0,
        failed: 0,
        finished: completed ? 1 : 0,
      },
    };
    return route.fulfill({ json: payload });
  });
  await page.goto("/");
  await page.getByRole("tab", { name: "GitOps", exact: true }).click();
  // Org subgroups inside a host start collapsed; drill in to see the job rows.
  await page.locator('[data-ops-action="org-subgroup-toggle"]').first().click();
  await page.locator('[data-ops-action="repo-subgroup-toggle"]').first().click();
  // Live updates pause while focus or the pointer sits inside a table.
  await page.locator('[data-ops-action="repo-subgroup-toggle"]').first().blur();
  await page.mouse.move(0, 0);
  return () => {
    changed = true;
  };
}

test("a confirmed completion is labeled before the running list collapses", async ({ page }) => {
  const changeJobs = await loadJobs(page, "completion");
  const finishing = page.getByRole("row", { name: /compile/ });
  const remaining = page.getByRole("row", { name: /pack/ });
  await expect(finishing).toBeVisible();
  const before = await remaining.evaluate((row) => row.getBoundingClientRect().top + scrollY);

  changeJobs();
  await page.clock.fastForward(12_000);
  await expect(finishing.getByText("Completed")).toBeVisible();
  await expect(finishing).toHaveAttribute("data-job-result", "success");
  expect(await remaining.evaluate((row) => row.getBoundingClientRect().top + scrollY)).toBe(before);

  // Animations run on the real clock, not the test clock. Freeze the collapse's animations
  // as they are created, or a slow machine finishes them before the collapse is measured.
  await page.evaluate(() => {
    const animate = Reflect.get(Element.prototype, "animate");
    Element.prototype.animate = function (keyframes, options): Animation {
      const animation = animate.call(this, keyframes, options);
      if (this.closest("tbody") !== null) animation.pause();
      return animation;
    };
  });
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

test("a new running job makes space in white, then returns to its normal color", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const changeJobs = await loadJobs(page, "arrival");
  const arriving = page.getByRole("row", { name: /compile/ });
  const remaining = page.getByRole("row", { name: /pack/ });
  await expect(remaining).toBeVisible();
  const before = await remaining.evaluate((row) => row.getBoundingClientRect().top + scrollY);

  // Freeze WAAPI animations as they are created so the test can inspect each phase.
  await page.evaluate(() => {
    const animate = Reflect.get(Element.prototype, "animate");
    Element.prototype.animate = function (keyframes, options): Animation {
      const animation = animate.call(this, keyframes, options);
      if (this.closest("tbody") !== null) animation.pause();
      return animation;
    };
  });
  changeJobs();
  await page.clock.fastForward(12_000);
  await expect(arriving).toHaveAttribute("data-entering", "");
  await expect(arriving).toHaveCSS("color", "rgb(255, 255, 255)");
  const midway = await arriving.evaluate((row) => {
    for (const animation of row.closest("tbody")?.getAnimations({ subtree: true }) ?? []) {
      animation.pause();
      animation.currentTime = Number(animation.effect?.getTiming().duration) / 2;
    }
    return (row.nextElementSibling?.getBoundingClientRect().top ?? 0) + scrollY;
  });

  await arriving.evaluate((row) => {
    for (const animation of row.closest("tbody")?.getAnimations({ subtree: true }) ?? []) {
      animation.finish();
    }
  });
  await expect(arriving).not.toHaveAttribute("data-entering");
  const after = await remaining.evaluate((row) => row.getBoundingClientRect().top + scrollY);
  expect(midway).toBeGreaterThan(before);
  expect(after).toBeGreaterThan(midway);
  const normal = await remaining.evaluate((row) => getComputedStyle(row).color);
  const fading = await arriving.evaluate((row) => {
    for (const animation of row.getAnimations({ subtree: true })) {
      animation.pause();
      animation.currentTime = Number(animation.effect?.getTiming().duration) / 2;
    }
    return getComputedStyle(row).color;
  });
  expect(fading).not.toBe("rgb(255, 255, 255)");
  expect(fading).not.toBe(normal);
  await arriving.evaluate((row) => {
    for (const animation of row.getAnimations({ subtree: true })) animation.finish();
  });
  await expect(arriving).toHaveCSS("color", normal);
});
