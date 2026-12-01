import { expect, test } from "@playwright/test";

import { METRIC_FIELDS } from "../src/api";

const now = 1_800_000_000;
const metrics = Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1]));

test("Attestations tab shows build-artifact attributes, chart, stdout/stderr inspector, and transition to 24h completed", async ({
  page,
}) => {
  await page.clock.install({ time: now * 1000 });
  await page.addInitScript(() => {
    class TestStream extends EventTarget {
      constructor() {
        super();
        window.addEventListener("test-sample", (event) => {
          if (event instanceof MessageEvent && typeof event.data === "string") {
            this.dispatchEvent(new MessageEvent("sample", { data: event.data }));
          }
        });
      }
    }
    Object.defineProperty(window, "EventSource", { value: TestStream });
  });

  let completedCount = 0;
  await page.route("**/api/**", async (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/attestation-stats", async (route) =>
    route.fulfill({
      json: {
        version: 1,
        start_unix_ms: (now - 86400) * 1000,
        end_unix_ms: now * 1000,
        completed: completedCount,
        succeeded: completedCount,
        failed: 0,
        worker_ms: completedCount > 0 ? { p50: 1500, p95: 1500 } : { p50: null, p95: null },
        command_ms: completedCount > 0 ? { p50: 1200, p95: 1200 } : { p50: null, p95: null },
        publication_ms: completedCount > 0 ? { p50: 25, p95: 25 } : { p50: null, p95: null },
        lock_ms: completedCount > 0 ? { p50: 4, p95: 4 } : { p50: null, p95: null },
        preparation_ms: completedCount > 0 ? { p50: 220, p95: 220 } : { p50: null, p95: null },
        postprocessing_ms: completedCount > 0 ? { p50: 55, p95: 55 } : { p50: null, p95: null },
        recent:
          completedCount > 0
            ? [
                {
                  worker: "dell-fsx3mn2",
                  session: "a".repeat(32),
                  action: "cargo-clippy",
                  target: "x86_64-unknown-linux-gnu",
                  repo: "forge-ci/soldr",
                  branch: "main",
                  commit: "abcdef0123456789abcdef0123456789abcdef01",
                  exit_code: 0,
                  started_unix_ms: (now - 5) * 1000,
                  finished_unix_ms: (now - 3) * 1000,
                  worker_ms: 1500,
                  command_ms: 1200,
                  publication_ms: 25,
                  lock_ms: 4,
                  preparation_ms: 220,
                  postprocessing_ms: 55,
                },
              ]
            : [],
      },
    }),
  );
  await page.route("**/api/hosts", async (route) =>
    route.fulfill({
      json: [
        {
          host: { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "on-prem" },
          online: true,
          last_seen: now,
          latest: {
            ...metrics,
            ts: now,
            attestation: {
              running: 1,
              cpu_pct: 22.0,
              observed_at: now - 1,
              pipeline: { worker_version: "0.9.64", stats_configured: true, outbox_pending: 0 },
              requests: [
                {
                  command: "soldr cargo check -p bosn",
                  crate: "bosn",
                  repo: "forge-ci/bosn",
                  branch: "main",
                  commit: "1122334455667788990011223344556677889900",
                  slot: 1,
                  elapsed_s: 12.0,
                  cpu_pct: 22.0,
                  session: "b".repeat(32),
                  kind: "paired",
                  action: "cargo-check",
                  stage: "prepare",
                  stage_elapsed_s: 2.0,
                  started_at: now - 12,
                  output_lines_total: 1,
                  output_truncated: false,
                  output_tail: [{ stream: "stdout", text: "Preparing workspace", t_ms: 200 }],
                },
              ],
            },
          },
        },
        {
          host: { id: "dell-fsx3mn2", label: "dell-fsx3mn2", role: "runner", location: "on-prem" },
          online: true,
          last_seen: now,
          latest: {
            ...metrics,
            ts: now,
            attestation: {
              running: 1,
              cpu_pct: 48.0,
              observed_at: now - 1,
              pipeline: { worker_version: "0.9.64", stats_configured: true, outbox_pending: 0 },
              requests: [
                {
                  command: "soldr cargo clippy -p soldr-cli",
                  crate: "soldr-cli",
                  repo: "forge-ci/soldr",
                  branch: "main",
                  commit: "abcdef0123456789abcdef0123456789abcdef01",
                  slot: 0,
                  elapsed_s: 18.0,
                  cpu_pct: 48.0,
                  session: "a".repeat(32),
                  kind: "paired",
                  action: "cargo-clippy",
                  target: "x86_64-unknown-linux-gnu",
                  stage: "command",
                  stage_elapsed_s: 15.0,
                  started_at: now - 18,
                  timings: { lock_ms: 4, preparation_ms: 220 },
                  output_lines_total: 2,
                  output_truncated: false,
                  output_tail: [
                    { stream: "stdout", text: "Checking soldr-cli v0.9.64", t_ms: 800 },
                    { stream: "stderr", text: "warning: clippy note on live run", t_ms: 1100 },
                  ],
                },
              ],
            },
          },
        },
        {
          host: { id: "admin-droplet", label: "Admin droplet", role: "admin", location: "nyc1" },
          online: true,
          last_seen: now,
          latest: { ...metrics, ts: now },
        },
      ],
    }),
  );
  await page.route("**/api/history?**", async (route) =>
    route.fulfill({
      json: {
        now,
        hosts: {
          "dell-jw22zc3": {
            ts: [now],
            columns: Object.fromEntries(METRIC_FIELDS.map((field) => [field, [1]])),
          },
          "dell-fsx3mn2": {
            ts: [now],
            columns: Object.fromEntries(METRIC_FIELDS.map((field) => [field, [1]])),
          },
        },
      },
    }),
  );

  await page.goto("/");
  await page.getByRole("tab", { name: "Attestations" }).click();

  await expect(page.getByRole("heading", { name: "Attestations", exact: true })).toBeVisible();
  await expect(page.locator(".attest-active-row")).toHaveCount(2);
  await expect(page.locator(".attest-active-row").getByText("forge-ci/soldr")).toBeVisible();
  await expect(page.getByText("No completed attestations in this 24-hour period.")).toBeVisible();

  await page.getByRole("button", { name: /Inspect \(2\)/ }).click();
  await expect(page.getByText("warning: clippy note on live run")).toBeVisible();

  // Move pointer/focus off the table so UpdateGate resumes live SSE updates
  await page.getByRole("heading", { name: "Attestations", exact: true }).click();

  // Finish the fsx3mn2 attestation and observe it move into 24-hour completed table & chart
  completedCount = 1;
  await page.evaluate(
    (data) => {
      window.dispatchEvent(new MessageEvent("test-sample", { data }));
    },
    JSON.stringify({
      host: "dell-fsx3mn2",
      sample: {
        ...metrics,
        ts: now + 5,
        attestation: {
          running: 0,
          cpu_pct: 0,
          observed_at: now + 5,
          pipeline: { worker_version: "0.9.64", stats_configured: true, outbox_pending: 0 },
          requests: [],
          recent: [
            {
              session: "a".repeat(32),
              kind: "paired",
              action: "cargo-clippy",
              crate: "soldr-cli",
              target: "x86_64-unknown-linux-gnu",
              repo: "forge-ci/soldr",
              branch: "main",
              commit: "abcdef0123456789abcdef0123456789abcdef01",
              slot: 0,
              exit_code: 0,
              started_at: now - 5,
              finished_at: now + 4,
              output_lines_total: 2,
              output_truncated: false,
              output_tail: [{ stream: "stdout", text: "Finished dev [unoptimized]", t_ms: 1400 }],
            },
          ],
        },
      },
    }),
  );
  await page.clock.runFor(5000);

  await expect(page.locator(".attest-active-row")).toHaveCount(1);
  await expect(page.locator(".attest-completed-row")).toHaveCount(1);
  await expect(page.locator(".attest-latency-svg")).toBeVisible();
  await page.locator(".attest-completed-row .attest-inspect-btn").click();
  await expect(page.getByText("Finished dev [unoptimized]")).toBeVisible();
});
