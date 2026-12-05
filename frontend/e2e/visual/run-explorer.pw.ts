import { expect, test, type Page } from "@playwright/test";

import { expectViewScreenshots, visualOnly } from "../helpers/visual";

test.use({ timezoneId: "UTC", locale: "en-US" });

const run = {
  id: 7,
  run_attempt: 2,
  status: "completed",
  conclusion: "success",
  name: "Build",
  html_url: "https://github.com/forge-ci/tests/actions/runs/7",
  head_sha: "0123456789abcdef0123456789abcdef01234567",
  artifact_transfers: [
    { mode: "local-lan", key: "target-cache", handoff_ms: 12.5, bytes: 734_003_200 },
    { mode: "redirect-r2", key: "dist", handoff_ms: 2140, bytes: 52_428_800, sha256_ok: false },
  ],
};
const queued = { id: 6, run_attempt: 1, status: "queued", name: null };
const job = {
  id: 8,
  run_id: 7,
  run_attempt: 2,
  status: "completed",
  conclusion: "failure",
  name: "Linux",
  html_url: "https://github.com/forge-ci/tests/actions/runs/7/job/8",
  runner_id: 31,
  runner_name: "dell-jw22zc3-04",
  artifact_transfers: [{ mode: "peer-lan", key: "sccache", handoff_ms: 48, bytes: 1_048_576 }],
};

async function snapshots(page: Page): Promise<void> {
  const api = "**/api/run-views";
  await page.route(api + "/orgs", (route) => route.fulfill({ json: ["forge-ci", "zackees"] }));
  await page.route("**/api/operator/access", (route) => route.fulfill({ json: {} }));
  await page.route(api + "/forge-ci/orgs/forge-ci/repos", (route) =>
    route.fulfill({ json: { repos: ["soldr", "tests"] } }),
  );
  await page.route(api + "/forge-ci/orgs/forge-ci/repos/tests", (route) =>
    route.fulfill({ json: { runs: [run, queued] } }),
  );
  await page.route(api + "/forge-ci/orgs/forge-ci/repos/soldr", (route) =>
    route.fulfill({ json: { runs: [] } }),
  );
  await page.route(api + "/forge-ci/runs/7?*", (route) =>
    route.fulfill({ json: { org: "forge-ci", repo: "tests", run, jobs: [job] } }),
  );
  await page.route(api + "/forge-ci/jobs/8", (route) => route.fulfill({ json: job }));
  await page.route(api + "/forge-ci/jobs/8/log?*", (route) =>
    route.fulfill({ json: { chunks: [], next: 0, eof: true } }),
  );
  await page.route(/\/api\/run-views\/forge-ci\/events(?:\?|$)/, (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "retry: 60000\n\n" }),
  );
}

test("Run explorer matches its baselines: organizations, repositories, runs, a run and a job", async ({
  page,
}) => {
  visualOnly();
  await snapshots(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  // The part of each page that comes from the Signal snapshot.
  const snapshot = page.locator("#view > div").first();
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/v2");
  await expect(
    page.getByRole("link", { name: "Fleet policy and routing overrides" }),
  ).toBeVisible();
  await expectViewScreenshots(page, page.locator("body"), "runs-home");

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci");
  await expect(snapshot.getByRole("link", { name: "tests", exact: true })).toBeVisible();
  await expectViewScreenshots(page, snapshot, "runs-org");

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci/tests");
  await expect(snapshot.getByRole("link", { name: "Build · success" })).toBeVisible();
  await expect(snapshot.getByRole("link", { name: "Run 6 · queued" })).toBeVisible();
  await expectViewScreenshots(page, snapshot, "runs-repo");

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci/soldr");
  await expect(snapshot.getByText("No runs observed.")).toBeVisible();
  await expectViewScreenshots(page, snapshot, "runs-repo-empty");

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci/tests/7?attempt=2");
  await expect(snapshot.getByRole("link", { name: "Linux · failure" })).toBeVisible();
  await expect(snapshot.getByLabel("Artifact transfers")).toContainText("sha256 mismatch");
  await expectViewScreenshots(page, snapshot, "runs-run");

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci/tests/7/8?attempt=2");
  await expect(snapshot.getByRole("link", { name: "dell-jw22zc3-04" })).toBeVisible();
  await expect(snapshot.getByRole("heading", { name: "Memory timeline" })).toBeVisible();
  await expectViewScreenshots(page, snapshot, "runs-job");

  expect(errors).toEqual([]);
});
