import type { Page } from "@playwright/test";

import { toWireIsoUtc } from "../../src/time";
import { event } from "./incidents";

const run = { id: 7, run_attempt: 1, status: "in_progress", name: "Build" };
const job = { ...run, id: 8, run_id: 7, name: "Linux" };

/** First of the two UTC days the fixture's events fall on. */
export const MEMORY_DAY_MS = Date.UTC(2026, 10, 28, 12);
export const MEMORY_NEXT_DAY_MS = Date.UTC(2026, 10, 29, 12);

function sse(events: readonly { id: string }[]): string {
  return `retry: 60000\n\n${events.map((item) => `id: ${item.id}\ndata: ${JSON.stringify(item)}\n\n`).join("")}`;
}

/**
 * Route a day of retained memory events for `forge-ci/tests`: 48 sampled jobs of
 * `Build / Linux` (peaks of 1 to 48 MiB, expected 44, maximum 47), one suspension
 * sent twice, and OOM kills on two days, one of them in another repository.
 * Register the page's snapshot routes first; these routes are added on top.
 */
export async function memoryDay(page: Page): Promise<void> {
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
      ts: toWireIsoUtc(MEMORY_DAY_MS + i * 1800000),
    };
  });
  const context = { repo: "tests", run_id: 147, run_attempt: 2, ts: toWireIsoUtc(MEMORY_DAY_MS) };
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
  await page.route(/\/api\/run-views\/forge-ci\/events(?:\?|$)/, (route) =>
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
        { ...oom, ...context, id: "51", repo: "other", ts: toWireIsoUtc(MEMORY_NEXT_DAY_MS) },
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
