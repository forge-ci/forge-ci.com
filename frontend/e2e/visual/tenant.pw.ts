import { expect, test, type Page } from "@playwright/test";

import { expectViewScreenshots, visualOnly } from "../helpers/visual";

const desktop = { width: 1280, height: 900 };

const repositories = [
  {
    name: "example",
    enabled: true,
    labels: ["forge-quick", "linux"],
    minutes: 312,
    cache_bytes: 734_003_200,
    latest_run_id: 12,
    latest_job_id: 87,
  },
  {
    name: "docs",
    enabled: false,
    labels: [],
    minutes: 0,
    cache_bytes: 0,
    latest_run_id: null,
    latest_job_id: null,
  },
];
const scopes = [
  { id: "build", repositories: ["example", "docs"], bytes: 1024, quota_bytes: 4096 },
  { id: "empty", repositories: [], bytes: 0, quota_bytes: 4096 },
];

async function tenant(page: Page, snapshot: object): Promise<void> {
  await page.route("**/api/tenant/orgs", (route) => route.fulfill({ json: ["acme", "forge-ci"] }));
  await page.route("**/api/tenant/acme/console", (route) => route.fulfill({ json: snapshot }));
}

test("Tenant console matches its baselines: repositories, cache scopes, usage and a reset", async ({
  page,
}) => {
  visualOnly();
  await tenant(page, {
    owner: true,
    install_available: true,
    installation_id: 42,
    repositories,
    scopes,
    period: "December 2026",
  });
  await page.route("**/api/tenant/acme/scopes/build/reset", (route) =>
    route.fulfill({ status: 503 }),
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const body = page.locator("body");

  await page.setViewportSize(desktop);
  await page.goto("/tenant");
  await expect(page.getByRole("button", { name: "Disable example" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable docs" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Job 87" })).toBeVisible();
  await expectViewScreenshots(page, body, "tenant-owner");

  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "Reset build" }).click();
  await expect(page.getByRole("button", { name: "Confirm reset" })).toBeDisabled();
  await page.getByLabel("Type build to confirm").blur();
  await expectViewScreenshots(page, page.locator("#scopes"), "tenant-reset-open");

  await page.setViewportSize(desktop);
  await page.getByLabel("Type build to confirm").fill("build");
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByRole("status")).toHaveText("Signal tenant service is unavailable.");
  await expect(page.getByRole("button", { name: "Confirm reset" })).toBeEnabled();
  await page.getByRole("button", { name: "Confirm reset" }).blur();
  await expectViewScreenshots(page, body, "tenant-reset-failed");

  expect(errors).toEqual([]);
});

test("Tenant console matches its baselines: a member's view, the install link and no access", async ({
  page,
}) => {
  visualOnly();
  await tenant(page, {
    owner: false,
    install_available: true,
    installation_id: 42,
    repositories,
    scopes,
    period: "December 2026",
  });
  const body = page.locator("body");

  await page.setViewportSize(desktop);
  await page.goto("/tenant?org=acme");
  await expect(page.getByRole("heading", { name: "example" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Reset/ })).toHaveCount(0);
  await expectViewScreenshots(page, body, "tenant-member");

  await tenant(page, {
    owner: true,
    install_available: true,
    installation_id: null,
    repositories: [],
    scopes: [],
    period: "December 2026",
  });
  await page.setViewportSize(desktop);
  await page.goto("/tenant?org=acme");
  await expect(page.getByRole("link", { name: "Install GitHub App" })).toBeVisible();
  await expect(page.getByText("No installed repositories.")).toBeVisible();
  await expectViewScreenshots(page, body, "tenant-install");

  await page.setViewportSize(desktop);
  await page.goto("/tenant?org=other");
  await expect(page.getByRole("status")).toHaveText("Organization access denied.");
  await expectViewScreenshots(page, body, "tenant-denied");
});
