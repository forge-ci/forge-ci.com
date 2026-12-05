import { expect, test } from "@playwright/test";

import {
  artifactsOnline,
  auditEntries,
  janitorResult,
  OPERATOR_NOW_MS,
  operatorRoutes,
  policy,
} from "../fixtures/operator";
import { expectViewScreenshots, visualOnly } from "../helpers/visual";

test.use({ timezoneId: "UTC", locale: "en-US" });

const desktop = { width: 1280, height: 900 };

test("Operator console matches its baselines: drift, overrides, audit and the janitor", async ({
  page,
}) => {
  visualOnly();
  await page.clock.setFixedTime(OPERATOR_NOW_MS);
  await operatorRoutes(page, { artifacts: artifactsOnline, entries: auditEntries, nextBefore: 1 });
  await page.route("**/api/operator/artifacts/janitor", (route) =>
    route.fulfill({ json: { ...janitorResult, dry_run: true, warnings: ["1 spool active"] } }),
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const body = page.locator("body");
  const janitor = page.getByRole("region", { name: "Artifact Cache Janitor" });

  await page.setViewportSize(desktop);
  await page.goto("/v2/operator");
  await expect(page.getByText("Signal policy hash differs from GitHub")).toBeVisible();
  await expect(page.getByText("Temporary routing drift")).toBeVisible();
  await expect(page.getByRole("button", { name: "End override" })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Load earlier commands" })).toBeVisible();
  await expect(janitor.getByText(/Status: online/)).toBeVisible();
  await expectViewScreenshots(page, body, "operator-loaded");

  // End an override: the command form is filled in for it, with the routing scope shown.
  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "End override" }).first().click();
  await expect(page.getByLabel("Lane (Signal policy class)")).toHaveValue("obs-rust");
  await page.getByLabel("Reason").fill("Dell is back");
  await page.getByLabel("Expiry (local time)").fill("2026-11-30T11:00");
  await page.getByRole("button", { name: "Record command" }).click();
  await expect(page.getByText("Enter a reason and a future expiry.")).toBeVisible();
  await janitor.getByRole("button", { name: "Run Sweep", exact: true }).click();
  await expect(janitor.getByText(/Confirm live janitor sweep/)).toBeVisible();
  await page.getByLabel("Reason").blur();
  await janitor.getByRole("button", { name: "Confirm live sweep" }).blur();
  await expectViewScreenshots(page, body, "operator-command-and-confirm");

  await page.setViewportSize(desktop);
  await janitor.getByRole("button", { name: "Dry-Run Sweep" }).click();
  await expect(janitor.getByText("Dry-run sweep completed (no objects deleted).")).toBeVisible();
  await janitor.getByRole("button", { name: "Dry-Run Sweep" }).blur();
  await expectViewScreenshots(page, janitor, "operator-janitor-result");

  expect(errors).toEqual([]);
});

test("Operator console matches its baselines: policy errors, a diff and the draft link", async ({
  page,
}) => {
  visualOnly();
  await page.clock.setFixedTime(OPERATOR_NOW_MS);
  await operatorRoutes(page);
  await page.route("**/api/operator/policy", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { ...policy, source: "lane_cap: 2\n", signal_hash: null } });
      return;
    }
    const edit: unknown = route.request().postDataJSON();
    const text = JSON.stringify(edit);
    if (text.includes("-1")) {
      await route.fulfill({
        status: 422,
        json: {
          detail: [
            { loc: ["body", "lane_cap"], msg: "Must be at least zero" },
            { loc: ["body"], msg: "Unknown key: lanes" },
          ],
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        diff: "-lane_cap: 2\n+lane_cap: 3",
        url: text.includes('"publish":true')
          ? "https://github.com/forge-ci/gh-runner/pull/1"
          : undefined,
      },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const section = page.getByRole("region", { name: "Policy in GitHub" });
  const source = page.getByLabel("Policy YAML");
  const preview = page.getByRole("button", { name: "Validate and preview diff" });

  await page.setViewportSize(desktop);
  await page.goto("/v2/operator");
  await expect(page.getByText("Signal policy hash unavailable")).toBeVisible();
  await expect(page.getByText("No active overrides in the loaded audit.")).toBeVisible();
  await expect(page.getByText("No routing commands recorded.")).toBeVisible();
  await expect(page.getByText("Artifact cache relay is not configured")).toBeVisible();
  await expectViewScreenshots(page, page.locator("body"), "operator-empty");

  await page.setViewportSize(desktop);
  await source.fill("lane_cap: -1");
  await preview.click();
  await expect(page.getByText("lane_cap — Must be at least zero")).toBeVisible();
  await expect(page.getByText("Policy — Unknown key: lanes")).toBeVisible();
  await preview.blur();
  await expectViewScreenshots(page, section, "operator-policy-errors");

  await page.setViewportSize(desktop);
  await source.fill("lane_cap: 3");
  await preview.click();
  await expect(page.getByRole("button", { name: "Open draft pull request" })).toBeVisible();
  await preview.blur();
  await expectViewScreenshots(page, section, "operator-policy-diff");

  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "Open draft pull request" }).click();
  await expect(page.getByRole("link", { name: "View draft pull request on GitHub" })).toBeVisible();
  await expectViewScreenshots(page, section, "operator-policy-published");

  expect(errors).toEqual([]);
});

test("Operator console matches its baselines when its reads fail", async ({ page }) => {
  visualOnly();
  await page.clock.setFixedTime(OPERATOR_NOW_MS);
  await page.route("**/api/artifacts/status", (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/operator/policy", (route) =>
    route.fulfill({ status: 502, json: { detail: "GitHub policy file unavailable." } }),
  );
  await page.route("**/api/operator/toggles", (route) =>
    route.fulfill({ status: 503, json: { detail: "Signal is unavailable." } }),
  );
  await page.setViewportSize(desktop);
  await page.goto("/v2/operator");
  await expect(page.getByText("GitHub policy file unavailable.")).toBeVisible();
  await expect(page.getByText("Signal is unavailable.")).toBeVisible();
  await expect(page.getByText("Current routing overrides unavailable.")).toBeVisible();
  await expect(page.getByText("Artifact cache status unavailable.")).toBeVisible();
  await expectViewScreenshots(page, page.locator("body"), "operator-unavailable");
});
