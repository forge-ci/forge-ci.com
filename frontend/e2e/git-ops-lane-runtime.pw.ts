import { expect, test } from "@playwright/test";

import { assertAxeClean } from "./helpers/invariants";
import { mockJsonOnlyHistory } from "./helpers/telemetry";

test("renders atomic org lane chips without overflow across desktop/mobile and passes Axe", async ({
  page,
}) => {
  const now = 1_800_000_000;
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await mockJsonOnlyHistory(page);
  await page.route("**/api/hosts", async (route) => route.fulfill({ json: [] }));
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({ json: { now, hosts: {} } }),
  );
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({
      json: {
        now,
        observed_at: now - 10,
        repositories: ["forge-ci/reld", "forge-ci/soldr"],
        limited_repositories: [],
        host_options: ["dell-fsx3mn2"],
        hosts: [
          {
            host: "dell-fsx3mn2",
            lane: "forge-ci",
            age_s: 17,
            busy: 14,
            starting: 3,
            max: 24,
            queued: 2,
            hold: null,
          },
          {
            host: "dell-fsx3mn2",
            lane: "talos-hq",
            age_s: 17,
            busy: 5,
            starting: 0,
            max: 12,
            queued: 2,
            hold: null,
          },
        ],
        summary: {
          running: 2,
          dell: 2,
          hosted: 0,
          queued: 0,
          oldest_wait_s: null,
          wait_p50_s: 12,
          wait_p95_s: 45,
          runtime_p50_s: 1080,
          runtime_p95_s: 2100,
          over_typical: 1,
          failed: 0,
          finished: 18,
        },
        completions: [],
        jobs: [
          {
            id: 1,
            run_id: 101,
            repo: "forge-ci/reld",
            workflow: "CI",
            name: "Lint",
            branch: "main",
            conclusion: null,
            runner_name: "dell-fsx3mn2-dyn-forge-ci-1",
            runner: null,
            placement: "Dell",
            html_url: null,
            head_sha: "abcdef1",
            actor: "niteris",
            pr_number: null,
            labels: ["forge-pool"],
            ref: "main",
            state: "running",
            host: "dell-fsx3mn2",
            stale: false,
            completed_at: null,
            waited_s: 180,
            runtime_s: 2640,
            typical_s: 1080,
            p95_s: 2100,
            baseline_samples: 18,
            steps: [["Lint", "in_progress", null]],
          },
          {
            id: 2,
            run_id: 102,
            repo: "forge-ci/soldr",
            workflow: "CI",
            name: "Build",
            branch: "main",
            conclusion: null,
            runner_name: "dell-fsx3mn2-dyn-talos-hq-2",
            runner: null,
            placement: "Dell",
            html_url: null,
            head_sha: "1234567",
            actor: "niteris",
            pr_number: null,
            labels: ["forge-pool"],
            ref: "main",
            state: "running",
            host: "dell-fsx3mn2",
            stale: false,
            completed_at: null,
            waited_s: 2,
            runtime_s: 3840,
            typical_s: null,
            p95_s: null,
            baseline_samples: 0,
            steps: [["Build", "in_progress", null]],
          },
        ],
      },
    }),
  );

  await page.goto("/");
  await page.getByRole("tab", { name: "GitOps", exact: true }).click();
  await page.getByRole("button", { name: "By host", exact: true }).click();

  const summary = page.locator('[data-ops="host-summary"]');
  await expect(summary).toBeVisible();
  await expect(summary.locator('[data-ops="heartbeat"]')).toHaveCount(1);
  await expect(summary.locator('[data-ops="lane-chip"]')).toHaveCount(2);

  // Every lane chip keeps its lane name and slot counter on the exact same horizontal line.
  const chipAlignment = await summary.locator('[data-ops="lane-chip"]').evaluateAll((chips) =>
    chips.map((chip) => {
      const name = chip.querySelector('[data-ops="lane-name"]')?.getBoundingClientRect();
      const slots = chip.querySelector('[data-ops="lane-slots"]')?.getBoundingClientRect();
      return {
        text: chip.textContent.trim(),
        sameLine: name !== undefined && slots !== undefined && Math.abs(name.top - slots.top) < 6,
      };
    }),
  );
  expect(chipAlignment.every((chip) => chip.sameLine)).toBe(true);

  // Runtime p50/p95 summary card, legend, and dual markers are rendered cleanly.
  await expect(
    page.locator("[data-ui=stat]", { has: page.locator("span", { hasText: /^Runtime$/ }) }),
  ).toContainText("18m / 35m");
  await expect(page.locator('[data-ops="runtime-legend"]')).toContainText("p50");
  await expect(page.locator('[data-ops="runtime-legend"]')).toContainText("p95");
  await expect(page.locator('[data-ops="marker-p50"]')).toHaveCount(1);
  await expect(page.locator('[data-ops="marker-p95"]')).toHaveCount(1);
  await expect(page.locator('[data-ops="runtime-meta"]').first()).toHaveText("no baseline");
  await expect(page.locator('[data-ops="runtime-meta"]').nth(1)).toContainText("p50 18m · p95 35m");

  // Accessibility check on desktop light & dark.
  await assertAxeClean(page, '[data-ops="git-ops"]');

  // Mobile 390px: no horizontal document overflow and no lane chip escapes its host card.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileMetrics = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const card = document.querySelector('[data-ops="host-group"]')?.getBoundingClientRect();
    const chipsOverflow = [...document.querySelectorAll('[data-ops="lane-chip"]')].some((chip) => {
      const rect = chip.getBoundingClientRect();
      return card !== undefined && rect.right > card.right + 1;
    });
    const primarySameLine = [...document.querySelectorAll('[data-ops="lane-primary"]')].every(
      (el) => {
        const name = el.querySelector('[data-ops="lane-name"]')?.getBoundingClientRect();
        const slots = el.querySelector('[data-ops="lane-slots"]')?.getBoundingClientRect();
        return name !== undefined && slots !== undefined && Math.abs(name.top - slots.top) < 6;
      },
    );
    return { docOverflow, chipsOverflow, primarySameLine };
  });
  expect(mobileMetrics.docOverflow).toBeLessThanOrEqual(0);
  expect(mobileMetrics.chipsOverflow).toBe(false);
  expect(mobileMetrics.primarySameLine).toBe(true);
});
