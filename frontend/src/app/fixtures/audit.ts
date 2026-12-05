// Mock Git Ops audit payload shared by unit tests and Playwright screenshots.
import type { components } from "../../generated/api-types";
import { FIXTURE_NOW } from "./git-ops";

export type GitOpsFeedFixture = components["schemas"]["GitOpsFeed"];
type RepositoryFixture = components["schemas"]["ActionsRepository"];
type JobFixture = RepositoryFixture["jobs"][number];
type EventFixture = components["schemas"]["HostedRunnerEvent"];

function job(now: number, id: number, overrides: Partial<JobFixture>): JobFixture {
  return {
    id,
    run_id: 1000 + id,
    attempt: 1,
    workflow: "CI",
    title: "CI",
    branch: "main",
    name: "Linux x64",
    status: "completed",
    conclusion: "success",
    runner: "dell-fsx3mn2-forge-ci-1",
    placement: "Dell",
    created_at: now - 3700,
    started_at: now - 3600,
    completed_at: now - 3000,
    steps: [],
    ...overrides,
  };
}

function repositories(now: number): RepositoryFixture[] {
  const running = { status: "in_progress", conclusion: null, completed_at: null };
  const queued = { status: "queued", conclusion: null, started_at: null, completed_at: null };
  return [
    {
      name: "forge-ci/soldr",
      observed_at: now - 20,
      partial: false,
      jobs: [
        job(now, 1, { ...running, started_at: now - 600 }),
        job(now, 2, { ...running, name: "Clippy", placement: "GitHub hosted", runner: "gh-1" }),
        job(now, 3, queued),
        job(now, 4, {}),
        job(now, 5, { completed_at: now - 1800 }),
        job(now, 6, { conclusion: "failure" }),
      ],
    },
    {
      name: "talos-hq/clud",
      observed_at: now - 30,
      partial: true,
      jobs: [job(now, 7, { name: "Test workspace" }), job(now, 8, { conclusion: "timed_out" })],
    },
    { name: "forge-ci/forge-ci.com", observed_at: now - 900, partial: false, jobs: [] },
  ];
}

/** Three repositories (current, partial, stale) and `eventCount` runner events, newest first. */
export function auditFeed(eventCount = 34, now: number = FIXTURE_NOW): GitOpsFeedFixture {
  const events: EventFixture[] = [];
  for (let index = 0; index < eventCount; index += 1) {
    const finished = index % 2 === 0;
    events.push({
      id: `ev-${String(index)}`,
      host: index % 3 === 0 ? "dell-jw22zc3" : "dell-fsx3mn2",
      repo: index % 4 === 0 ? "talos-hq/clud" : "forge-ci/soldr",
      runner: `forge-ci-runner-${String((index % 5) + 1)}`,
      job: index % 4 === 0 ? "Test workspace" : "Linux x64",
      phase: finished ? "finished" : "started",
      result: finished ? (index % 10 === 0 ? "failure" : "success") : null,
      observed_at: now - 60 - index * 95,
    });
  }
  return {
    now,
    actions: { observed_at: now - 20, repositories: repositories(now) },
    runner_events: events,
  };
}
