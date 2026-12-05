import { expect, test } from "@playwright/test";

import { byHostJobsFeed } from "../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "./helpers/invariants";
import { prepareDashboard } from "./helpers/visual";

test("a jobs refresh updates the By host tree in place: nodes, open state and focus survive", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page, "manual");
  let requests = 0;
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    requests += 1;
    const feed = byHostJobsFeed();
    // From the second poll on, the Clippy job is gone and Linux x64 has moved a step.
    if (requests > 1) {
      feed.jobs = feed.jobs.filter((job) => job.name !== "Clippy");
      feed.summary.running -= 1;
      const linux = feed.jobs.find((job) => job.name === "Linux x64");
      if (linux !== undefined) {
        linux.steps = [
          ["Checkout", "completed", "success"],
          ["Run prescribed host tests", "completed", "success"],
          ["Upload", "in_progress", null],
        ];
      }
    }
    return route.fulfill({ json: feed });
  });

  await page.goto("/#gitops");
  const host = page.getByRole("button", { name: /dell-fsx3mn2/ });
  const group = host.locator("xpath=..");
  const org = group.locator('[data-ops-action="org-subgroup-toggle"]').first();
  const repo = group.locator('[data-ops-action="repo-subgroup-toggle"]').first();
  await org.click();
  await repo.click();
  const linux = group.getByRole("row", { name: /Linux x64/ });
  const clippy = group.getByRole("row", { name: /Clippy/ });
  await expect(linux).toContainText("2/3");
  await expect(clippy).toBeVisible();

  // Tag the live nodes. A rebuild would create new, untagged ones.
  for (const node of [host, org, repo, linux]) {
    await node.evaluate((el) => {
      el.setAttribute("data-kept", "yes");
    });
  }
  // Updates wait while focus or the pointer is inside a table, so park both on the host header.
  await host.focus();
  await page.mouse.move(0, 0);

  const before = requests;
  await page.clock.fastForward(12_000);
  await expect.poll(() => requests).toBeGreaterThan(before);
  await expect(clippy).toHaveCount(0);
  await expect(linux).toContainText("3/3");
  await expect(linux).toContainText("Upload");

  await expect(group.locator("[data-kept]")).toHaveCount(4);
  await expect(host).toBeFocused();
  await expect(org).toHaveAttribute("aria-expanded", "true");
  await expect(repo).toHaveAttribute("aria-expanded", "true");
  await expect(repo).toContainText("1 running");
  await expect(linux).toBeVisible();

  guard.assertNoErrors();
});
