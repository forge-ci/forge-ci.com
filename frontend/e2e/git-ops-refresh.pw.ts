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

test("a jobs refresh updates By org in place: the toolbar, open groups and rows survive", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page, "manual");
  let requests = 0;
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    requests += 1;
    const feed = byHostJobsFeed();
    if (requests > 1) {
      feed.jobs = feed.jobs.filter((job) => job.name !== "Clippy");
      feed.summary.running -= 1;
    }
    return route.fulfill({ json: feed });
  });

  await page.goto("/#gitops");
  const byOrg = page.getByRole("button", { name: "By org", exact: true });
  await byOrg.click();
  // Switching sections replaces the toolbar; focus stays on the control that was used.
  await expect(byOrg).toBeFocused();
  await expect(byOrg).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/group=org/);

  const group = page.locator('details[data-group-key="org:forge-ci"]');
  await group.locator("summary").click();
  const linux = group.getByRole("row", { name: /Linux x64/ });
  await expect(linux).toBeVisible();
  await expect(group.getByRole("row", { name: /Clippy/ })).toBeVisible();
  for (const node of [byOrg, group, linux]) {
    await node.evaluate((el) => {
      el.setAttribute("data-kept", "yes");
    });
  }
  // Updates wait while focus or the pointer is inside a table, so park both on the toolbar.
  await byOrg.focus();
  await page.mouse.move(0, 0);

  const before = requests;
  await page.clock.fastForward(12_000);
  await expect.poll(() => requests).toBeGreaterThan(before);
  await expect(group.getByRole("row", { name: /Clippy/ })).toHaveCount(0);
  await expect(page.locator("[data-kept]")).toHaveCount(3);
  await expect(byOrg).toBeFocused();
  await expect(group).toHaveAttribute("open", "");
  await expect(linux).toBeVisible();

  guard.assertNoErrors();
});

test("the filter bar keeps typed text and focus across a refresh and clears in one step", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page, "manual");
  const queries: string[] = [];
  await page.route("**/api/git-ops/jobs?**", async (route) => {
    queries.push(new URL(route.request().url()).search);
    return route.fulfill({ json: byHostJobsFeed() });
  });

  await page.goto("/#gitops");
  const filters = page.locator('[data-ops-region="filters"]');
  const org = filters.locator("select").first();
  const repo = filters.locator("select").nth(1);
  const search = filters.getByRole("searchbox");
  const clear = filters.getByRole("button", { name: "Clear filters" });
  await expect(org.locator("option")).toHaveCount(3);
  await expect(clear).toBeHidden();

  // Choosing an organization limits the repositories on offer.
  await org.selectOption("talos-hq");
  await expect(repo.locator("option")).toHaveText(["All", "talos-hq/clud"]);
  await expect(page).toHaveURL(/org=talos-hq/);
  await expect(filters.locator("label", { hasText: "Org" })).toHaveAttribute("data-active", "true");

  // "/" focuses the search box; typing is debounced into one request.
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await search.pressSequentially("job:test ");
  await page.clock.fastForward(300);
  await expect.poll(() => queries.at(-1)).toContain("q=job%3Atest");
  await expect(page).toHaveURL(/q=job/);

  // A poll must not touch the box: the trailing space and focus stay.
  const before = queries.length;
  await page.clock.fastForward(12_000);
  await expect.poll(() => queries.length).toBeGreaterThan(before);
  await expect(search).toHaveValue("job:test ");
  await expect(search).toBeFocused();
  await expect(org).toHaveValue("talos-hq");

  await clear.click();
  await expect(search).toHaveValue("");
  await expect(org).toHaveValue("");
  await expect(repo.locator("option")).toHaveCount(4);
  await expect(clear).toBeHidden();
  await expect(page).not.toHaveURL(/org=|q=/);

  // Back restores the filters from the URL.
  await page.goBack();
  await expect(org).toHaveValue("talos-hq");
  await expect(search).toHaveValue("job:test");

  guard.assertNoErrors();
});

test("Git Ops includes the third Dell in the host filter and running job tree", async ({
  page,
}) => {
  await prepareDashboard(page, "manual");
  const host = "dell-jw09673";
  const feed = byHostJobsFeed();
  feed.host_options.push(host);
  if (feed.hosts === null) throw new Error("Missing lane fixtures");
  feed.hosts.push({
    host,
    lane: "forge-ci",
    age_s: 5,
    starting: 0,
    busy: 1,
    queued: 0,
    max: 24,
    hold: null,
  });
  const job = feed.jobs.find((item) => item.name === "Linux x64");
  if (job === undefined) throw new Error("Missing Linux job fixture");
  job.host = host;
  job.runner_name = host + "-dyn-forge-ci-11";
  await page.route("**/api/git-ops/jobs?**", (route) => route.fulfill({ json: feed }));
  await page.goto("/#gitops");
  const group = page.getByRole("button", { name: /dell-jw09673/ }).locator("xpath=..");
  await group.locator('[data-ops-action="org-subgroup-toggle"]').click();
  await group.locator('[data-ops-action="repo-subgroup-toggle"]').click();
  await expect(group.getByRole("row", { name: /Linux x64/ })).toBeVisible();
  const filter = page.getByRole("combobox", { name: "Host", exact: true });
  await filter.selectOption(host);
  await expect(filter).toHaveValue(host);
});
