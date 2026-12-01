import { expect, test } from "@playwright/test";

test("installs the app, enables a repo, and sees its first job", async ({ page }) => {
  let installed = false;
  let enabled = false;
  await page.route("**/api/tenant/orgs", (route) => route.fulfill({ json: ["acme"] }));
  const github = "https://github.com/apps/forge-ci/installations/new?state=fixture";
  const callback = "http://127.0.0.1:4176/tenant/install/callback?installation_id=42&state=fixture";
  await page.route("**/api/tenant/acme/install", (route) =>
    route.fulfill({ contentType: "text/html", body: `<a href="${github}">Continue to GitHub</a>` }),
  );
  await page.route(github, (route) =>
    route.fulfill({ contentType: "text/html", body: `<a href="${callback}">Install on acme</a>` }),
  );
  await page.route("**/tenant/install/callback?*", (route) => {
    installed = true;
    return route.fulfill({ status: 302, headers: { location: "/tenant?org=acme" } });
  });
  await page.route("**/api/tenant/acme/console", (route) =>
    route.fulfill({
      json: {
        owner: true,
        install_available: true,
        installation_id: installed ? 42 : null,
        repositories: installed
          ? [
              {
                name: "example",
                enabled,
                labels: ["forge-quick"],
                minutes: 3,
                cache_bytes: 1024,
                latest_run_id: enabled ? 12 : null,
                latest_job_id: enabled ? 87 : null,
              },
            ]
          : [],
        scopes: installed
          ? [{ id: "build", repositories: ["example"], bytes: 1024, quota_bytes: 4096 }]
          : [],
        period: "December 2026",
      },
    }),
  );
  await page.route("**/api/tenant/acme/repos/example", (route) => {
    expect(route.request().postDataJSON()).toEqual({ enabled: true });
    enabled = true;
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/tenant/acme/scopes/build/reset", (route) => {
    expect(route.request().postDataJSON()).toEqual({ confirmation: "build" });
    return route.fulfill({ json: { id: "audit-1", actor: "github:42", scope: "build" } });
  });

  const run = { id: 12, name: "CI", status: "completed", run_attempt: 1 };
  const job = { id: 87, run_id: 12, run_attempt: 1, name: "First build", status: "completed" };
  await page.route("**/api/run-views/acme/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/runs/12")) {
      return route.fulfill({ json: { org: "acme", repo: "example", run, jobs: [job] } });
    }
    if (path.endsWith("/jobs/87")) return route.fulfill({ json: job });
    return route.fulfill({ status: 404 });
  });

  await page.goto("/tenant");
  await page.getByRole("link", { name: "Install GitHub App" }).click();
  await page.getByRole("link", { name: "Continue to GitHub" }).click();
  await page.getByRole("link", { name: "Install on acme" }).click();
  await page.getByRole("button", { name: "Enable example" }).click();
  await expect(page.getByRole("link", { name: "Job 87" })).toHaveAttribute(
    "href",
    "/v2/acme/example/12/87",
  );
  await page.getByRole("link", { name: "Usage" }).click();
  await expect(page.getByRole("cell", { name: "1024" })).toBeVisible();
  await page.getByRole("button", { name: "Reset build" }).click();
  await expect(page.getByRole("button", { name: "Confirm reset" })).toBeDisabled();
  await page.getByLabel("Type build to confirm").fill("build");
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByRole("status")).toHaveText("Scope build reset. Audit entry audit-1.");
  await page.getByRole("link", { name: "Job 87" }).click();
  await expect(page.getByRole("heading", { name: "First build · completed" })).toBeVisible();
});
