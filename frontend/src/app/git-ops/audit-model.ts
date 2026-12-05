// Git Ops audit data: repository metrics and runner events matched to repositories.
import { duration } from "../../format";
import type { GitOpsHistoryJob, GitOpsHistoryRepo, GitOpsRunnerEvent } from "../../git-ops/schemas";

export const DEFAULT_EVENTS_LIMIT = 30;
export const MAX_ALL_EVENTS = 500;
const MAX_CORRELATION_S = 300;
/** A repository snapshot older than this is stale. */
const FRESH_S = 360;
const DAY_S = 86_400;

const isRunning = (job: GitOpsHistoryJob): boolean => job.status === "in_progress";
const isWaiting = (job: GitOpsHistoryJob): boolean => job.status !== "completed" && !isRunning(job);
const isFailed = (job: GitOpsHistoryJob): boolean =>
  job.conclusion === "failure" || job.conclusion === "timed_out";

export interface IndexedJobTiming {
  readonly repo: string;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
}

export type RepoJobIndex = ReadonlyMap<string, readonly IndexedJobTiming[]>;

export interface ResolvedRunnerEvent {
  readonly event: GitOpsRunnerEvent;
  readonly repo: string;
  readonly searchText: string;
}

export type Coverage = "current" | "partial" | "stale";

/** One row of the repository metrics table. Counts cover the last 24 hours. */
export interface RepositoryMetrics {
  readonly name: string;
  readonly running: number;
  readonly waiting: number;
  readonly dell: number;
  readonly completed: number;
  readonly failed: number;
  readonly p95Runtime: string;
  readonly coverage: Coverage;
}

function percentile(numbers: number[], fraction: number): string {
  numbers.sort((a, b) => a - b);
  const result = numbers[Math.ceil(numbers.length * fraction) - 1];
  return result === undefined ? "—" : duration(result);
}

export function repositoryMetrics(repo: GitOpsHistoryRepo, nowS: number): RepositoryMetrics {
  const isFresh = repo.observed_at !== null && nowS - repo.observed_at <= FRESH_S;
  const active = repo.jobs.filter(isRunning);
  const completed = repo.jobs.filter(
    (job) => job.completed_at !== null && nowS - job.completed_at <= DAY_S,
  );
  const durations = completed.flatMap((job) =>
    job.conclusion !== "success" || job.started_at === null || job.completed_at === null
      ? []
      : [Math.max(0, job.completed_at - job.started_at)],
  );
  const freshCoverage: Coverage = repo.partial ? "partial" : "current";
  return {
    name: repo.name,
    running: active.length,
    waiting: repo.jobs.filter(isWaiting).length,
    dell: active.filter((job) => job.placement === "Dell").length,
    completed: completed.length,
    failed: completed.filter(isFailed).length,
    p95Runtime: percentile(durations, 0.95),
    coverage: isFresh ? freshCoverage : "stale",
  };
}

export function buildRepoJobIndex(repos: readonly GitOpsHistoryRepo[]): RepoJobIndex {
  const index = new Map<string, IndexedJobTiming[]>();
  for (const repo of repos) {
    for (const job of repo.jobs) {
      if (job.runner === null) continue;
      if (job.started_at === null && job.completed_at === null) continue;
      const key = `${job.runner}\0${job.name}`;
      let bucket = index.get(key);
      if (bucket === undefined) {
        bucket = [];
        index.set(key, bucket);
      }
      bucket.push({
        repo: repo.name,
        startedAt: job.started_at,
        completedAt: job.completed_at,
      });
    }
  }
  return index;
}

export function resolveEventRepository(event: GitOpsRunnerEvent, index: RepoJobIndex): string {
  if (event.repo !== null && event.repo !== "") return event.repo;
  const runnerKey = `${event.host}-${event.runner.replace("-runner-", "-")}`;
  const entries = index.get(`${runnerKey}\0${event.job}`);
  if (entries === undefined) return "—";
  let bestRepo = "—";
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const time = event.phase === "started" ? entry.startedAt : entry.completedAt;
    if (time === null) continue;
    const distance = Math.abs(event.observed_at - time);
    if (distance <= MAX_CORRELATION_S && distance < bestDistance) {
      bestDistance = distance;
      bestRepo = entry.repo;
    }
  }
  return bestRepo;
}

/** Match every event to a repository once, so filtering only compares strings. */
export function resolveRunnerEvents(
  events: readonly GitOpsRunnerEvent[],
  repos: readonly GitOpsHistoryRepo[],
): ResolvedRunnerEvent[] {
  const index = buildRepoJobIndex(repos);
  return events.map((event) => {
    const repo = resolveEventRepository(event, index);
    return {
      event,
      repo,
      searchText:
        `${repo} ${event.host} ${event.runner} ${event.job} ${event.phase} ${event.result ?? ""}`.toLowerCase(),
    };
  });
}

export function formatEventsFooterNote(total: number, showAll: boolean): string {
  if (!showAll) {
    return `Showing latest ${String(DEFAULT_EVENTS_LIMIT)} of ${String(total)} events`;
  }
  if (total > MAX_ALL_EVENTS) {
    return `Showing latest ${String(MAX_ALL_EVENTS)} of ${String(total)} events (capped at ${String(MAX_ALL_EVENTS)} — use search to filter)`;
  }
  return `Showing all ${String(total)} events`;
}

export function formatEventsToggleLabel(total: number, showAll: boolean): string {
  if (showAll) return `Show latest ${String(DEFAULT_EVENTS_LIMIT)}`;
  return total > MAX_ALL_EVENTS
    ? `Show up to ${String(MAX_ALL_EVENTS)}`
    : `Show all ${String(total)}`;
}
