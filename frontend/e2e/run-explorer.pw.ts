import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { formatLocalDay, toWireIsoUtc } from "../src/time";
import { event, incidents } from "./fixtures/incidents";

const org = "/v2/forge-ci";
const eventsRoute = /\/api\/run-views\/forge-ci\/events(?:\?|$)/;
const jobPath = org + "/tests/7/8";
const run = { id: 7, run_attempt: 1, status: "in_progress", name: "Build" };
const job = { ...run, id: 8, run_id: 7, name: "Linux" };

function sse(events: { id: string; kind: string }[], retry = 60_000): string {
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
  await page.route(eventsRoute, (route) =>
    route.fulfill({ contentType: "text/event-stream", body: sse([]) }),
  );
}

for (const incident of incidents) {
  test(incident.name, async ({ page }) => {
    await snapshots(page);
    await page.route(eventsRoute, (route) =>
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
  await page.route(eventsRoute, (route) => {
    cursors.push(route.request().headers()["last-event-id"]);
    const initial = { seq: first.id, state: { ...job, status: "in_progress" } };
    const body =
      cursors.length === 1
        ? `event: snapshot\ndata: ${JSON.stringify(initial)}\n\n${sse([first], 600_000)}`
        : cursors.length === 2
          ? sse([resync], 1)
          : sse([after]);
    return route.fulfill({ contentType: "text/event-stream", body });
  });
  let snapshotsRead = 0;
  await page.route("**/jobs/8", (route) => {
    snapshotsRead += 1;
    return route.fulfill({
      headers: { "X-Event-ID": snapshotsRead > 1 ? resync.id : "0" },
      json: snapshotsRead > 1 ? { ...job, status: "completed" } : job,
    });
  });
  await page.goto(jobPath);
  await expect(page.getByRole("heading", { name: "Linux · in_progress" })).toBeVisible();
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

async function memoryDay(page: Page): Promise<void> {
  await snapshots(page);
  const day = Date.UTC(2026, 10, 28, 12);
  const nextDay = Date.UTC(2026, 10, 29, 12);
  const samples = Array.from({ length: 48 }, (_, i) => {
    const runId = 100 + i;
    const jobId = 200 + i;
    return {
      v: 1,
      source: "node",
      org: "forge-ci",
      id: String(i + 1).padStart(26, "0"),
      kind: "node.mem.sample",
      job_id: jobId,
      data: { current_mib: i + 1, expected_mib: 44 },
      repo: "tests",
      run_id: runId,
      run_attempt: 2,
      ts: toWireIsoUtc(day + i * 1800000),
    };
  });
  const context = { repo: "tests", run_id: 147, run_attempt: 2, ts: toWireIsoUtc(day) };
  const suspension = event(49, {
    kind: "vm.suspended",
    host: "dell-a",
    job_id: 247,
    data: {},
  });
  const oom = event(50, {
    kind: "vm.oom",
    host: "dell-b",
    job_id: 247,
    data: { rss_bytes: 48 * 1048576, limit_bytes: 47 * 1048576 },
  });
  await page.route(eventsRoute, (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: sse([
        ...samples.flatMap((sample) => [
          {
            ...sample,
            id: `boot-${sample.id}`,
            kind: "node.vm.booted",
            data: { mem_max_mib: 47 },
          },
          sample,
        ]),
        { ...suspension, ...context },
        { ...suspension, ...context },
        { ...oom, ...context },
        { ...oom, ...context, id: "51", repo: "other", ts: toWireIsoUtc(nextDay) },
        { ...oom, ...context, id: "52", org: "another-org", host: "foreign" },
      ]),
    }),
  );
  await page.route(/\/jobs\/2\d\d$/, (route) => {
    const id = Number(route.request().url().split("/").at(-1));
    return route.fulfill({
      json: {
        ...job,
        id,
        run_id: id - 100,
        run_attempt: 2,
        workflow_name: "Build",
      },
    });
  });
  await page.route("**/runs/147?attempt=2", (route) =>
    route.fulfill({
      json: {
        org: "forge-ci",
        repo: "tests",
        run: { ...run, id: 147, run_attempt: 2 },
        jobs: [{ ...job, id: 247, run_id: 147, run_attempt: 2 }],
      },
    }),
  );
  await page.route("**/jobs/247/log?*", (route) =>
    route.fulfill({ json: { chunks: [], next: 0, eof: true } }),
  );
}

test("a day of memory peaks renders p95 within two seconds and links to source jobs", async ({
  page,
}) => {
  await memoryDay(page);
  const started = performance.now();
  await page.goto(org + "/tests?profile=");
  const p95 = page.getByRole("link", { name: "46 MiB", exact: true });
  await expect(p95).toBeVisible();
  expect(performance.now() - started).toBeLessThan(2000);
  const row = page.getByRole("row", { name: /Build \/ Linux/ });
  for (const value of ["24 MiB", "48 MiB", "48", "4 / 48 (8.3%)", "1"]) {
    await expect(row.getByRole("link", { name: value, exact: true }).first()).toBeVisible();
  }
  await expect(row.getByRole("link", { name: "48", exact: true })).toHaveCount(2);
  const violation = row
    .getByRole("link", { name: "1", exact: true })
    .and(row.locator('a[href$="#over-maximum"]'));
  await expect(violation).toBeVisible();
  await expect(row.getByRole("link", { name: "1", exact: true })).toHaveCount(3);
  await p95.click();
  await expect(page.getByText("Expected budget 44 MiB", { exact: true })).toBeVisible();
  await expect(page.getByText("Maximum budget 47 MiB", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Memory contract violation (47 MiB maximum)", { exact: false }).first(),
  ).toBeVisible();
  const outlier = page.locator("#outliers").getByRole("link", { name: "Run 147 · job 247" });
  await expect(outlier).toHaveAttribute("href", org + "/tests/147/247?attempt=2");
  await outlier.click();
  await expect(page.getByRole("heading", { name: "Linux · in_progress" })).toBeVisible();
});

test("fleet memory reports deduplicated suspensions and OOM kills by local day and host", async ({
  page,
}) => {
  await memoryDay(page);
  await page.goto(org);
  await page.getByRole("link", { name: "Fleet memory" }).click();
  const table = page.getByRole("table", { name: "Memory incidents by local day and host" });
  const dayOne = formatLocalDay(Date.UTC(2026, 10, 28, 12));
  const dayTwo = formatLocalDay(Date.UTC(2026, 10, 29, 12));
  const suspension = table.getByRole("row", { name: `${dayOne} dell-a 1 0` });
  const oom = table.getByRole("row", { name: `${dayOne} dell-b 0 1` });
  await expect(table.getByRole("row", { name: `${dayTwo} dell-b 0 1` })).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(4);
  await suspension.getByRole("link", { name: "1", exact: true }).click();
  await expect(page).toHaveURL(/#fleet-.*-suspension$/);
  await expect(
    page
      .locator(`${new URL(page.url()).hash} + ul`)
      .getByRole("link", { name: "tests / run 147 · job 247" }),
  ).toHaveAttribute("href", org + "/tests/147/247?attempt=2");
  await expect(oom).toBeVisible();
});
