import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import type { Envelope } from "../src/vendor/forge-events/types";
import { event, incidents } from "./fixtures/incidents";

const org = "/v2/forge-ci";
const jobPath = org + "/tests/7/8";
const run = { id: 7, run_attempt: 1, status: "in_progress", name: "Build" };
const job = { ...run, id: 8, run_id: 7, name: "Linux" };

function sse(events: Envelope[], retry = 60_000): string {
  return `retry: ${String(retry)}\n\n${events.map((item) => `id: ${item.id}\n${item.kind === "resync" ? "event: resync\n" : ""}data: ${JSON.stringify(item)}\n\n`).join("")}`;
}

async function snapshots(page: Page): Promise<void> {
  const api = "**/api/run-views";
  await page.route(api + "/orgs", (route) => route.fulfill({ json: ["forge-ci"] }));
  await page.route("**/api/operator/access", (route) => route.fulfill({ status: 403 }));
  await page.route(api + "/forge-ci/orgs/forge-ci/repos", (route) =>
    route.fulfill({ json: { repos: ["tests"] } }),
  );
  await page.route(api + "/forge-ci/orgs/forge-ci/repos/tests", (route) =>
    route.fulfill({ json: { runs: [run] } }),
  );
  await page.route(api + "/forge-ci/runs/7", (route) =>
    route.fulfill({ json: { org: "forge-ci", repo: "tests", run, jobs: [job] } }),
  );
  await page.route(api + "/forge-ci/jobs/8", (route) => route.fulfill({ json: job }));
  await page.route(api + "/forge-ci/jobs/8/log?*", (route) =>
    route.fulfill({ json: { chunks: [], next: 0, eof: true } }),
  );
  await page.route(api + "/forge-ci/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: sse([]) }),
  );
}

for (const incident of incidents) {
  test(incident.name, async ({ page }) => {
    await snapshots(page);
    await page.route("**/forge-ci/events", (route) =>
      route.fulfill({ contentType: "text/event-stream", body: sse(incident.events) }),
    );
    await page.goto(org + incident.view);
    await expect(page.getByText(incident.expected, { exact: true })).toBeVisible();
  });
}

test("one million stored lines stay virtual and searchable", async ({ page }) => {
  await snapshots(page);
  const lines = Array.from({ length: 1_000_000 }, (_, i) =>
    i === 123 || i === 899_999 ? `target line ${String(i + 1)}\n` : "ordinary output\n",
  );
  const chunks: { offset: number; data: string }[] = [];
  let offset = 0;
  for (let start = 0; start < lines.length; start += 50_000) {
    const data = lines.slice(start, start + 50_000).join("");
    chunks.push({ offset, data });
    offset += data.length;
  }
  await page.route("**/jobs/8/log?*", (route) => {
    const from = Number(new URL(route.request().url()).searchParams.get("from"));
    const chunk = chunks.find((item) => item.offset === from);
    const next = from + (chunk?.data.length ?? 0);
    return route.fulfill({
      json: { chunks: chunk ? [chunk] : [], next, eof: next === offset },
    });
  });

  await page.goto(jobPath);
  const output = page.getByRole("region", { name: "Stored job logs" });
  await expect(output).toContainText("1000000", { timeout: 15_000 });
  expect(await output.locator("*").count()).toBeLessThan(100);
  await output.focus();
  await page.keyboard.press("Home");
  await expect(output.getByText("1 ordinary output", { exact: true })).toBeInViewport();
  const controls = page.getByRole("group", { name: "Search stored job logs" });

  const started = performance.now();
  await page.getByRole("searchbox", { name: "Search stored job logs" }).fill("target");
  await expect(page.getByText("Match 1 of 2")).toBeVisible();
  expect(performance.now() - started).toBeLessThan(1500);
  await expect(output.getByText("124 target line 124")).toBeInViewport();
  await controls.getByRole("button", { name: "Next match" }).click();
  await expect(output.getByText("900000 target line 900000")).toBeInViewport();
  expect(await output.locator("*").count()).toBeLessThan(100);
  await controls.getByRole("button", { name: "Previous match" }).click();
  await expect(output.getByText("124 target line 124")).toBeInViewport();
});

test("a ten-minute reconnect resumes from the cursor and reports expired replay", async ({
  page,
}) => {
  await page.clock.install();
  await snapshots(page);
  const first = event(1, { kind: "job.log", job_id: 8, data: { line: 1, text: "before gap" } });
  const after = event(3, { kind: "job.log", job_id: 8, data: { line: 3, text: "after gap" } });
  const resync = event(2, { kind: "resync", data: { skipped: 1 } });
  const cursors: (string | undefined)[] = [];
  await page.route("**/forge-ci/events", (route) => {
    cursors.push(route.request().headers()["last-event-id"]);
    const body =
      cursors.length === 1
        ? sse([first], 600_000)
        : cursors.length === 2
          ? sse([resync], 1)
          : sse([after]);
    return route.fulfill({ contentType: "text/event-stream", body });
  });
  let snapshotsRead = 0;
  await page.route("**/jobs/8", (route) => {
    snapshotsRead += 1;
    return route.fulfill({ json: snapshotsRead > 1 ? { ...job, status: "completed" } : job });
  });
  await page.goto(jobPath);
  await expect(page.getByText(/before gap/)).toBeVisible();
  await page.clock.fastForward(600_000);
  await expect(page.getByText(/Signal could not replay/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Linux · completed" })).toBeVisible();
  await expect(page.getByText(/after gap/)).toBeVisible();
  expect(cursors).toEqual([undefined, first.id, resync.id]);
});

for (const path of [
  "/v2",
  org,
  org + "/tests",
  org + "/tests/7",
  jobPath,
  jobPath + "/1",
  org + "/tests?profile=",
]) {
  test(`axe ${path}`, async ({ page }) => {
    await snapshots(page);

    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    const result = await new AxeBuilder({ page }).analyze();
    expect(result.violations.map((violation) => violation.id)).toEqual([]);
  });
}
