import { expect, test } from "@playwright/test";

import { fleetPolicy } from "../src/app/fixtures/fleet";
import { byHostJobsFeed, FIXTURE_NOW } from "../src/app/fixtures/git-ops";
import { attachConsoleErrorGuard } from "./helpers/invariants";
import { prepareDashboard } from "./helpers/visual";

test("Fleet policy records a drain only after confirmation and keeps the form across refreshes", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page, "manual");
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: byHostJobsFeed() }),
  );
  let loads = 0;
  await page.route("**/api/git-ops/fleet", async (route) => {
    loads += 1;
    return route.fulfill({ json: fleetPolicy() });
  });
  const posted: unknown[] = [];
  await page.route("**/api/git-ops/fleet/*/requests", async (route) => {
    posted.push({
      url: new URL(route.request().url()).pathname,
      body: route.request().postDataJSON() as unknown,
    });
    return route.fulfill({
      status: 202,
      json: { id: "req-42", expires_at: FIXTURE_NOW + 5400 },
    });
  });

  await page.goto("/#gitops/fleet");
  const fleet = page.locator('[data-ops-region="fleet"]');
  const host = fleet.locator('select[name="host"]');
  const reason = fleet.locator('input[name="reason"]');
  const deadline = fleet.locator('input[name="deadline"]');
  const submit = fleet.getByRole("button", { name: "Record request" });
  const confirm = fleet.getByRole("alertdialog");
  await expect(fleet.getByRole("row")).toHaveCount(5);
  await expect(deadline).toHaveValue("90");

  // An empty reason is refused and focus moves to the field.
  await submit.click();
  await expect(reason).toBeFocused();
  await expect(confirm).toBeHidden();

  await host.selectOption("dell-jw22zc3");
  await deadline.fill("45");
  await reason.fill("kernel update");
  await reason.press("Enter");
  await expect(confirm).toContainText(
    'Confirm draining dell-jw22zc3 (45m deadline · "kernel update")?',
  );
  await expect(fleet.getByRole("button", { name: "Confirm drain" })).toBeFocused();
  expect(posted).toHaveLength(0);

  // Editing the form withdraws the question.
  await reason.fill("kernel update 6.18");
  await expect(confirm).toBeHidden();

  // A poll must not reset what the user typed or selected.
  const before = loads;
  await page.clock.fastForward(13_000);
  await expect.poll(() => loads).toBeGreaterThan(before);
  await expect(host).toHaveValue("dell-jw22zc3");
  await expect(deadline).toHaveValue("45");
  await expect(reason).toHaveValue("kernel update 6.18");

  await submit.click();
  await fleet.getByRole("button", { name: "Cancel" }).click();
  await expect(fleet.getByText("Drain request cancelled.")).toBeVisible();
  await expect(submit).toBeFocused();
  expect(posted).toHaveLength(0);

  await submit.click();
  await fleet.getByRole("button", { name: "Confirm drain" }).click();
  await expect(fleet.getByText(/Request recorded for dell-jw22zc3 · req-42\./)).toBeVisible();
  expect(posted).toEqual([
    {
      url: "/api/git-ops/fleet/dell-jw22zc3/requests",
      body: { action: "drain", reason: "kernel update 6.18", deadline_minutes: 45 },
    },
  ]);
  await expect(reason).toHaveValue("");
  await expect(host).toHaveValue("dell-jw22zc3");
  await expect(deadline).toHaveValue("45");

  // Undo drain has no deadline and needs no confirmation.
  await fleet.locator("form select").nth(1).selectOption("undrain");
  await expect(deadline).toBeHidden();
  await reason.fill("update cancelled");
  await submit.click();
  await expect.poll(() => posted.length).toBe(2);
  expect(posted[1]).toEqual({
    url: "/api/git-ops/fleet/dell-jw22zc3/requests",
    body: { action: "undrain", reason: "update cancelled" },
  });

  guard.assertNoErrors();
});

test("Fleet policy shows a retry banner when the fleet cannot be loaded", async ({ page }) => {
  await prepareDashboard(page);
  await page.route("**/api/git-ops/jobs?**", async (route) =>
    route.fulfill({ json: byHostJobsFeed() }),
  );
  let fail = true;
  await page.route("**/api/git-ops/fleet", async (route) =>
    fail ? route.fulfill({ status: 503 }) : route.fulfill({ json: fleetPolicy() }),
  );
  await page.goto("/#gitops/fleet");
  const fleet = page.locator('[data-ops-region="fleet"]');
  await expect(fleet.getByRole("alert")).toContainText("Fleet state could not be loaded.");
  await expect(fleet.locator("form")).toHaveCount(0);

  fail = false;
  await fleet.getByRole("button", { name: "Retry" }).click();
  await expect(fleet.getByRole("row")).toHaveCount(5);
  await expect(fleet.getByRole("alert")).toBeHidden();
});
