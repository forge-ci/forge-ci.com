// Mock GitOps payloads shared by unit tests and Playwright screenshots.
//
// Everything is derived from one `now`, so a view rendered from these fixtures
// is identical on every run.
import type { components } from "../../generated/api-types";

export type JobsFeedFixture = components["schemas"]["JobsFeed"];
export type LiveJobFixture = components["schemas"]["LiveJob"];

export const FIXTURE_NOW = 1_800_000_000;

type JobOverrides = Partial<LiveJobFixture> & Pick<LiveJobFixture, "id" | "repo" | "name">;

function runningJob(now: number, runtimeS: number, overrides: JobOverrides): LiveJobFixture {
  return {
    run_id: 100 + overrides.id,
    attempt: 1,
    workflow: "CI",
    title: "CI",
    branch: "main",
    status: "in_progress",
    conclusion: null,
    runner_name: null,
    runner: null,
    placement: "Dell",
    html_url: null,
    head_sha: "abcdef123456",
    actor: "niteris",
    pr_number: null,
    labels: ["forge-pool"],
    created_at: now - runtimeS - 10,
    started_at: now - runtimeS,
    ref: "main",
    state: "running",
    host: "dell-fsx3mn2",
    slot: null,
    stale: false,
    completed_at: null,
    waited_s: 10,
    runtime_s: runtimeS,
    typical_s: 600,
    p95_s: 1020,
    baseline_samples: 12,
    eta: null,
    steps: [
      ["Checkout", "completed", "success"],
      ["Build", "in_progress", null],
      ["Upload", "queued", null],
    ],
    ...overrides,
  };
}

function byHostJobs(now: number): LiveJobFixture[] {
  return [
    runningJob(now, 2640, {
      id: 1,
      repo: "forge-ci/soldr",
      name: "Linux x64",
      slot: "forge-ci-11",
      runner_name: "dell-fsx3mn2-dyn-forge-ci-11",
      ref: "pr",
      pr_number: 4557,
      typical_s: 1080,
      p95_s: 2100,
      baseline_samples: 18,
      eta: {
        basis: "step_profile",
        confidence: "high",
        remaining_p50_s: 840,
        remaining_p95_s: 1100,
        finish_at_p50: now + 840,
        finish_at_p95: now + 1100,
        matched_steps: 2,
        total_remaining_steps: 2,
        samples: 18,
      },
      steps: [
        ["Checkout", "completed", "success"],
        ["Run prescribed host tests", "in_progress", null],
        ["Upload", "queued", null],
      ],
    }),
    runningJob(now, 310, {
      id: 2,
      repo: "forge-ci/soldr",
      name: "Clippy",
      slot: "forge-ci-4",
      runner_name: "dell-fsx3mn2-dyn-forge-ci-4",
      actor: "ci-bot",
    }),
    runningJob(now, 95, {
      id: 3,
      repo: "forge-ci/forge-ci.com",
      name: "Docker gate",
      slot: "forge-ci-2",
      runner_name: "dell-fsx3mn2-dyn-forge-ci-2",
      typical_s: null,
      p95_s: null,
      baseline_samples: 0,
      steps: [],
    }),
    runningJob(now, 420, {
      id: 4,
      repo: "talos-hq/clud",
      name: "Test workspace",
      slot: "talos-hq-3",
      runner_name: "dell-fsx3mn2-dyn-talos-hq-3",
      actor: "zackees",
      steps: [
        ["Checkout", "completed", "success"],
        ["cargo test", "in_progress", null],
      ],
    }),
    runningJob(now, 1500, {
      id: 5,
      repo: "forge-ci/soldr",
      name: "Windows x64",
      host: "dell-jw22zc3",
      slot: "forge-ci-1",
      runner_name: "dell-jw22zc3-dyn-forge-ci-1",
      stale: true,
    }),
    runningJob(now, 75, {
      id: 6,
      repo: "forge-ci/soldr",
      name: "macOS arm64",
      placement: "GitHub hosted",
      host: "GitHub hosted",
      runner_name: "GitHub Actions 12",
      labels: ["macos-15"],
    }),
  ];
}

/** Two Dell hosts and one hosted runner: three levels of host, org and repo groups. */
export function byHostJobsFeed(now: number = FIXTURE_NOW): JobsFeedFixture {
  const lane = { age_s: 12, starting: 0, queued: 0, hold: null };
  return {
    now,
    observed_at: now - 8,
    repositories: ["forge-ci/forge-ci.com", "forge-ci/soldr", "talos-hq/clud"],
    limited_repositories: [],
    host_options: ["dell-fsx3mn2", "dell-jw22zc3"],
    completions: [],
    hosts: [
      {
        ...lane,
        host: "dell-fsx3mn2",
        lane: "forge-ci",
        busy: 14,
        starting: 2,
        max: 24,
        queued: 1,
      },
      { ...lane, host: "dell-fsx3mn2", lane: "talos-hq", busy: 5, max: 12 },
      {
        ...lane,
        host: "dell-jw22zc3",
        lane: "forge-ci",
        busy: 1,
        max: 24,
        hold: { reason: "drain", age_s: 600 },
      },
    ],
    summary: {
      running: 6,
      dell: 5,
      hosted: 1,
      other: 0,
      queued: 0,
      stale_running: 1,
      stale_queued: 0,
      oldest_wait_s: 10,
      wait_p50_s: 10,
      wait_p95_s: 10,
      runtime_p50_s: 900,
      runtime_p95_s: 2100,
      over_typical: 1,
      failed: 0,
      finished: 20,
    },
    jobs: byHostJobs(now),
  };
}

function queuedJob(now: number, waitedS: number, overrides: JobOverrides): LiveJobFixture {
  return runningJob(now, 0, {
    status: "queued",
    state: "queued",
    placement: "Unassigned",
    host: "Unassigned",
    runner_name: null,
    slot: null,
    created_at: now - waitedS,
    started_at: null,
    waited_s: waitedS,
    runtime_s: null,
    typical_s: 300,
    p95_s: 480,
    baseline_samples: 8,
    labels: ["self-hosted", "forge-pool", "extra-label"],
    steps: [],
    ...overrides,
  });
}

/** The By-host feed plus five queued jobs: the queue section, its overflow and By org counts. */
export function activeJobsFeed(now: number = FIXTURE_NOW): JobsFeedFixture {
  const feed = byHostJobsFeed(now);
  const queued = [
    queuedJob(now, 400, { id: 11, repo: "forge-ci/soldr", name: "Cache janitor" }),
    queuedJob(now, 95, { id: 12, repo: "forge-ci/soldr", name: "Docs", actor: "ci-bot" }),
    queuedJob(now, 60, { id: 13, repo: "talos-hq/clud", name: "Lint", labels: ["clud-linux-x64"] }),
    queuedJob(now, 30, { id: 14, repo: "forge-ci/forge-ci.com", name: "Docker gate" }),
    queuedJob(now, 5, { id: 15, repo: "forge-ci/soldr", name: "Nightly", ref: "branch" }),
  ];
  return {
    ...feed,
    jobs: [...feed.jobs, ...queued],
    summary: { ...feed.summary, queued: queued.length, oldest_wait_s: 400, wait_p95_s: 400 },
  };
}

function finishedJob(now: number, agoS: number, overrides: JobOverrides): LiveJobFixture {
  return runningJob(now, 600, {
    status: "completed",
    state: "finished",
    conclusion: "success",
    completed_at: now - agoS,
    created_at: now - agoS - 610,
    started_at: now - agoS - 600,
    steps: [
      ["Checkout", "completed", "success"],
      ["Build", "completed", "success"],
    ],
    ...overrides,
  });
}

/** What the API returns for the "Recently finished" filter: successes, a failure and a cancel. */
export function finishedJobsFeed(now: number = FIXTURE_NOW): JobsFeedFixture {
  const feed = byHostJobsFeed(now);
  return {
    ...feed,
    jobs: [
      finishedJob(now, 45, {
        id: 21,
        repo: "forge-ci/soldr",
        name: "Linux x64",
        slot: "forge-ci-3",
      }),
      finishedJob(now, 300, {
        id: 22,
        repo: "talos-hq/clud",
        name: "Test workspace",
        slot: "talos-hq-1",
        conclusion: "failure",
        steps: [
          ["Checkout", "completed", "success"],
          ["cargo test", "completed", "failure"],
        ],
      }),
      finishedJob(now, 700, {
        id: 23,
        repo: "forge-ci/forge-ci.com",
        name: "Docker gate",
        placement: "GitHub hosted",
        host: "GitHub hosted",
        conclusion: "cancelled",
      }),
    ],
  };
}

/** A feed with warnings: stale repositories, an old collector snapshot and failures. */
export function degradedJobsFeed(now: number = FIXTURE_NOW): JobsFeedFixture {
  const feed = activeJobsFeed(now);
  return {
    ...feed,
    observed_at: now - 400,
    limited_repositories: ["talos-hq/clud", "forge-ci/soldr"],
    summary: { ...feed.summary, failed: 3, finished: 40, stale_running: 1 },
  };
}
