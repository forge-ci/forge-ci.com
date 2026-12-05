import { expect, test, type Page } from "@playwright/test";

import { event } from "../fixtures/incidents";
import { memoryDay } from "../fixtures/memory-day";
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

test("Run explorer job activity matches its baselines: diagnostics, transfers, memory and steps", async ({
  page,
}) => {
  visualOnly();
  await snapshots(page);
  const at = (second: number): string => `2026-11-28T12:00:${String(second).padStart(2, "0")}Z`;
  const events = [
    event(1, { kind: "job.assigned", job_id: 8, data: { runner: "dell-jw22zc3-04" } }),
    event(2, { kind: "route.decision", job_id: 8, data: { pool: "e640", reason: "label match" } }),
    event(3, {
      kind: "job.step",
      job_id: 8,
      data: { number: 1, name: "Checkout", status: "completed", conclusion: "success" },
    }),
    event(4, {
      kind: "job.step",
      job_id: 8,
      data: { number: 2, name: "Build", status: "started" },
    }),
    event(5, {
      kind: "job.log",
      job_id: 8,
      data: {
        line: 1,
        text: "[forge-artifact] mode=stream-spool key=dist handoff_ms=24 bytes=2097152",
      },
    }),
    event(6, { kind: "job.log", job_id: 8, data: { line: 2, text: "Compiling soldr v0.9.0" } }),
    event(7, {
      kind: "mem.sample",
      job_id: 8,
      data: { rss_bytes: 256 * 1048576, limit_bytes: 2048 * 1048576, swap_bytes: 0 },
    }),
    event(8, {
      kind: "mem.sample",
      job_id: 8,
      data: { rss_bytes: 512 * 1048576, limit_bytes: 2048 * 1048576, swap_bytes: 0 },
    }),
    event(9, {
      kind: "node.health",
      host: "dell-fsx3mn2",
      data: { status: "down", detail: "Dispatcher crash loop" },
    }),
  ].map((item, index) => ({ ...item, ts: at(index) }));
  const body = `retry: 60000\n\n${events
    .map((item) => `id: ${item.id}\ndata: ${JSON.stringify(item)}\n\n`)
    .join("")}`;
  await page.route(/\/api\/run-views\/forge-ci\/events(?:\?|$)/, (route) =>
    route.fulfill({ contentType: "text/event-stream", body }),
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/v2/forge-ci/tests/7/8?attempt=2");
  const view = page.locator("#view");
  await expect(view.getByText("Routing: e640 · label match")).toBeVisible();
  await expect(view.getByRole("link", { name: "2. Build · started" })).toBeVisible();
  await expect(view.getByLabel("Observed artifact transfers")).toContainText("stream-spool · dist");
  await expect(view.getByText("Memory use, MiB · latest 512.0")).toBeVisible();
  await expect(view.locator("figure canvas")).toBeVisible();
  await expect(view.getByText("Connected to Signal")).toBeVisible();
  await expect(view.getByText(/Compiling soldr/)).toBeVisible();
  // The chart is sized when it is created, so it is captured at desktop width only.
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect(view).toHaveScreenshot(`runs-job-activity-desktop-${colorScheme}.png`);
  }

  await page.goto("/v2/forge-ci");
  await expect(view.getByText("dell-fsx3mn2: down · Dispatcher crash loop")).toBeVisible();
  await expectViewScreenshots(page, view, "runs-org-activity");

  expect(errors).toEqual([]);
});

test("Run explorer memory views match their baselines: fleet memory, profiles and one profile", async ({
  page,
}) => {
  visualOnly();
  await snapshots(page);
  await memoryDay(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const view = page.locator("#view");
  const desktop = { width: 1280, height: 900 };

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci?memory");
  await expect(
    view.getByRole("table", { name: "Memory incidents by local day and host" }),
  ).toBeVisible();
  await expect(view.getByRole("link", { name: "tests / run 147 · job 247" })).toHaveCount(2);
  await expectViewScreenshots(page, view, "runs-fleet-memory");

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci/tests?profile=");
  const row = view.getByRole("row", { name: /Build \/ Linux/ });
  await expect(row.getByRole("link", { name: "46 MiB", exact: true })).toBeVisible();
  await expectViewScreenshots(page, view, "runs-memory-profiles");

  await page.setViewportSize(desktop);
  await row.getByRole("link", { name: "46 MiB", exact: true }).click();
  await expect(view.getByRole("heading", { name: "Build / Linux" })).toBeVisible();
  await expect(view.getByText("Expected budget 44 MiB", { exact: true })).toBeVisible();
  await expect(view.locator("#suspensions + ul").getByRole("link")).toHaveCount(1);
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  await expectViewScreenshots(page, view, "runs-memory-profile");

  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci/soldr?profile=");
  await expect(
    view.getByText("No job memory samples retained by Signal for this view."),
  ).toBeVisible();
  await expectViewScreenshots(page, view, "runs-memory-profiles-empty");

  expect(errors).toEqual([]);
});

test("Run explorer log panels match their baselines: stored lines, a search match and no matches", async ({
  page,
}) => {
  visualOnly();
  await snapshots(page);
  const lines = Array.from({ length: 60 }, (_, i) =>
    i === 11 || i === 47 ? `target line ${String(i + 1)}\n` : `ordinary output ${String(i + 1)}\n`,
  ).join("");
  await page.route("**/api/run-views/forge-ci/jobs/8/log?*", (route) => {
    const from = Number(new URL(route.request().url()).searchParams.get("from"));
    return route.fulfill({
      json:
        from === 0
          ? { chunks: [{ offset: 0, data: lines }], next: lines.length, eof: true }
          : { chunks: [], next: lines.length, eof: true },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const view = page.locator("#view");
  const stored = page.getByRole("region", { name: "Stored job logs" });
  const controls = page.getByRole("group", { name: "Search stored job logs" });

  const desktop = { width: 1280, height: 900 };
  await page.setViewportSize(desktop);
  await page.goto("/v2/forge-ci/tests/7/8?attempt=2");
  await expect(stored.getByText("60 ordinary output 60", { exact: true })).toBeVisible();
  await expect(view.getByText("Waiting for log events.")).toBeVisible();
  await expectViewScreenshots(page, view, "runs-job-logs");

  await page.setViewportSize(desktop);
  await page.getByRole("searchbox", { name: "Search stored job logs" }).fill("target");
  await expect(controls.getByText("Match 1 of 2")).toBeVisible();
  await expect(stored.getByText("12 target line 12", { exact: true })).toBeVisible();
  await expectViewScreenshots(page, view, "runs-job-logs-match");

  await page.setViewportSize(desktop);
  await controls.getByRole("button", { name: "Next match" }).click();
  await expect(controls.getByText("Match 2 of 2")).toBeVisible();
  await expect(stored.getByText("48 target line 48", { exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search live job logs" }).fill("nothing");
  await expect(
    page.getByRole("group", { name: "Search live job logs" }).getByText("No matches"),
  ).toBeVisible();
  await expectViewScreenshots(page, view, "runs-job-logs-next");

  expect(errors).toEqual([]);
});
