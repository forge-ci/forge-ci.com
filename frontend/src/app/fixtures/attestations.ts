// Mock attestation telemetry shared by unit tests and Playwright screenshots.
import type { CompletedAttestation, Stats } from "../../attestation-model";
import { FIXTURE_NOW } from "./git-ops";
import { hostStatuses, type FixtureStatus } from "./hosts";

function request(now: number, index: number, extra: Record<string, unknown>): unknown {
  return {
    command: "soldr cargo clippy -p soldr-cli --all-targets",
    crate: "soldr-cli",
    repo: "forge-ci/soldr",
    branch: "main",
    commit: "abcdef0123456789abcdef0123456789abcdef01",
    slot: index,
    elapsed_s: 18,
    cpu_pct: 48,
    session: String(index).repeat(32),
    kind: "paired",
    action: "cargo-clippy",
    target: "x86_64-unknown-linux-gnu",
    stage: "command",
    stage_elapsed_s: 15,
    started_at: now - 18,
    timings: { lock_ms: 4, preparation_ms: 220 },
    output_lines_total: 2,
    output_truncated: false,
    output_tail: [
      { stream: "stdout", text: "Checking soldr-cli v0.9.64", t_ms: 800 },
      { stream: "stderr", text: "warning: unused variable `cache`", t_ms: 1100 },
    ],
    ...extra,
  };
}

/**
 * Two workers: one healthy with two requests in different stages (one of them
 * far over its typical duration), one with a queued outbox and a delivery fault.
 */
export function attestationHosts(now: number = FIXTURE_NOW): FixtureStatus[] {
  const [first, second, admin] = hostStatuses(now);
  if (first === undefined || second === undefined || admin === undefined) return [];
  const sample = first.latest ?? {};
  return [
    {
      ...first,
      btrfs_layers: undefined,
      disk_janitor: undefined,
      deploy_mode: undefined,
      latest: {
        ...sample,
        ts: now,
        attestation: {
          running: 2,
          cpu_pct: 61.5,
          observed_at: now - 1,
          pipeline: {
            worker_version: "0.9.64",
            stats_configured: true,
            outbox_pending: 0,
            last_delivery_ok_at: now - 12,
          },
          requests: [
            request(now, 1, {}),
            request(now, 2, {
              command: "soldr cargo check -p bosn",
              crate: "bosn",
              repo: "forge-ci/bosn",
              branch: "feat/cache-keys",
              commit: "1122334455667788990011223344556677889900",
              action: "cargo-check",
              stage: "prepare",
              stage_elapsed_s: 2,
              elapsed_s: 95,
              cpu_pct: 13.5,
              started_at: now - 95,
              timings: { lock_ms: 6 },
              output_lines_total: 1,
              output_tail: [{ stream: "stdout", text: "Preparing workspace", t_ms: 200 }],
            }),
          ],
        },
      },
    },
    {
      ...second,
      online: true,
      last_seen: now,
      latest: {
        ...sample,
        ts: now,
        attestation: {
          running: 0,
          cpu_pct: 0.4,
          observed_at: now - 2,
          pipeline: {
            worker_version: "0.9.63",
            stats_configured: true,
            outbox_pending: 3,
            last_delivery_error: "POST /v1/attestations: HTTP 503 from signal",
          },
          requests: [],
        },
      },
    },
    admin,
  ];
}

function completed(
  now: number,
  index: number,
  extra: Partial<CompletedAttestation>,
): CompletedAttestation {
  const finished = (now - 60 * (index + 1)) * 1000;
  return {
    worker: index % 2 === 0 ? "dell-fsx3mn2" : "dell-jw22zc3",
    session: String.fromCharCode(97 + index).repeat(32),
    action: "cargo-clippy",
    target: "x86_64-unknown-linux-gnu",
    repo: "forge-ci/soldr",
    branch: "main",
    commit: `${String(index)}bcdef0123456789abcdef0123456789abcdef0`,
    exit_code: 0,
    outcome_kind: "ok",
    started_unix_ms: finished - 1500,
    finished_unix_ms: finished,
    worker_ms: 1500,
    command_ms: 1200,
    publication_ms: 25,
    lock_ms: 4,
    preparation_ms: 220,
    postprocessing_ms: 51,
    ...extra,
  };
}

/** 24h statistics with a slow run, a command failure and a worker fault among the recent rows. */
export function attestationStats(now: number = FIXTURE_NOW): Stats & Record<string, unknown> {
  return {
    version: 1,
    start_unix_ms: (now - 86_400) * 1000,
    end_unix_ms: now * 1000,
    completed: 128,
    succeeded: 124,
    failed: 4,
    worker_faults: 1,
    command_failures: 3,
    worker_ms: { p50: 1500, p95: 6200 },
    command_ms: { p50: 1200, p95: 5400 },
    publication_ms: { p50: 25, p95: 90 },
    lock_ms: { p50: 4, p95: 2400 },
    preparation_ms: { p50: 220, p95: 610 },
    postprocessing_ms: { p50: 51, p95: 120 },
    recent: [
      completed(now, 0, {}),
      completed(now, 1, { worker_ms: 5200, command_ms: 4800, started_unix_ms: (now - 126) * 1000 }),
      completed(now, 2, { exit_code: 101, outcome_kind: "command_failed", branch: "fix/lints" }),
      completed(now, 3, {
        exit_code: 70,
        outcome_kind: "worker_fault",
        action: "cargo-check",
        repo: "forge-ci/bosn",
      }),
      completed(now, 4, { action: "cargo-check", repo: "forge-ci/bosn", worker_ms: 900 }),
      completed(now, 5, {}),
    ],
  };
}
