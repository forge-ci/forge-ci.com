// Filtering and outcome wording for the Attestations tables.
import {
  type ActiveEntry,
  isOverTypical,
  type LatencyBaselineIndex,
  type MergedCompletedRow,
  OUTCOME_KIND,
  resolveLatencyBaseline,
} from "../../attestation-model";
import type { ViewFilter } from "./summary-model";

export interface FilterState {
  view: ViewFilter;
  repo: string;
  worker: string;
  action: string;
  /** Lower-cased search text. */
  query: string;
}

export const VIEW_OPTIONS: readonly (readonly [ViewFilter, string])[] = [
  ["all", "All"],
  ["active", "Active"],
  ["completed", "Completed · 24h"],
  ["failed", "Failed"],
  ["slow", "Over typical (>2× p50)"],
];

export function isViewFilter(value: string): value is ViewFilter {
  return VIEW_OPTIONS.some(([view]) => view === value);
}

export function hasActiveFilters(filter: FilterState): boolean {
  return (
    filter.view !== "all" ||
    filter.repo !== "" ||
    filter.worker !== "" ||
    filter.action !== "" ||
    filter.query !== ""
  );
}

/** The p50 a row is compared with: its (repo, action) class, else the global one. */
export function activeBaselineMs(
  entry: ActiveEntry,
  baselines: LatencyBaselineIndex,
): number | null {
  const key = { repo: entry.request.repo ?? null, action: entry.request.action ?? null };
  return resolveLatencyBaseline(baselines, key)?.p50Ms ?? null;
}

export function completedBaselineMs(
  row: MergedCompletedRow,
  baselines: LatencyBaselineIndex,
): number | null {
  return resolveLatencyBaseline(baselines, { repo: row.repo, action: row.action })?.p50Ms ?? null;
}

function matchesQuery(query: string, parts: readonly (string | null | undefined)[]): boolean {
  if (query === "") return true;
  return parts
    .map((part) => part ?? "")
    .join(" ")
    .toLowerCase()
    .includes(query);
}

function matchesActiveFacets(entry: ActiveEntry, filter: FilterState): boolean {
  const { request } = entry;
  if (filter.repo !== "" && request.repo !== filter.repo) return false;
  if (filter.worker !== "" && entry.hostLabel !== filter.worker && entry.hostId !== filter.worker) {
    return false;
  }
  return filter.action === "" || request.action === filter.action;
}

export function matchesActive(
  entry: ActiveEntry,
  filter: FilterState,
  baselines: LatencyBaselineIndex,
): boolean {
  if (filter.view === "completed" || filter.view === "failed") return false;
  if (
    filter.view === "slow" &&
    !isOverTypical(entry.elapsedMs, activeBaselineMs(entry, baselines))
  ) {
    return false;
  }
  if (!matchesActiveFacets(entry, filter)) return false;
  const { request } = entry;
  return matchesQuery(filter.query, [
    entry.hostLabel,
    request.repo,
    request.branch,
    request.commit,
    request.crate,
    request.action,
    request.target,
    request.session,
    request.command,
  ]);
}

function matchesCompletedFacets(row: MergedCompletedRow, filter: FilterState): boolean {
  if (filter.repo !== "" && row.repo !== filter.repo) return false;
  if (filter.worker !== "" && row.worker !== filter.worker) return false;
  return filter.action === "" || row.action === filter.action;
}

export function matchesCompleted(
  row: MergedCompletedRow,
  filter: FilterState,
  baselines: LatencyBaselineIndex,
): boolean {
  if (filter.view === "active") return false;
  if (filter.view === "failed" && row.exitCode === 0) return false;
  if (filter.view === "slow" && !isOverTypical(row.workerMs, completedBaselineMs(row, baselines))) {
    return false;
  }
  if (!matchesCompletedFacets(row, filter)) return false;
  return matchesQuery(filter.query, [
    row.worker,
    row.repo,
    row.branch,
    row.commit,
    row.crate,
    row.action,
    row.target,
    row.session,
  ]);
}

export interface FilterOptions {
  readonly repos: readonly string[];
  readonly workers: readonly string[];
  readonly actions: readonly string[];
}

/** Every repository, worker and action seen in either table, sorted. */
export function filterOptions(
  active: readonly ActiveEntry[],
  completed: readonly MergedCompletedRow[],
): FilterOptions {
  const repos = new Set<string>();
  const workers = new Set<string>();
  const actions = new Set<string>();
  for (const entry of active) {
    if (entry.request.repo !== undefined) repos.add(entry.request.repo);
    workers.add(entry.hostLabel);
    if (entry.request.action !== undefined) actions.add(entry.request.action);
  }
  for (const row of completed) {
    if (row.repo !== null) repos.add(row.repo);
    workers.add(row.worker);
    actions.add(row.action);
  }
  const sorted = (set: Set<string>): string[] => [...set].sort((a, b) => a.localeCompare(b));
  return { repos: sorted(repos), workers: sorted(workers), actions: sorted(actions) };
}

function isPassed(row: MergedCompletedRow): boolean {
  return row.outcomeKind === OUTCOME_KIND.OK || row.exitCode === 0;
}

/** Outcome as a sentence, for the inspector. */
export function outcomeLabel(row: MergedCompletedRow): string {
  const exit = String(row.exitCode);
  if (row.outcomeKind === OUTCOME_KIND.WORKER_FAULT) return `Worker fault (exit ${exit})`;
  if (row.outcomeKind === OUTCOME_KIND.COMMAND_FAILED) return `Command failed (exit ${exit})`;
  return isPassed(row) ? "Passed (exit 0)" : `Failed (exit ${exit})`;
}

export interface OutcomeBadge {
  readonly tone: "pass" | "warn" | "fail";
  readonly label: string;
  readonly title?: string;
}

/** Outcome as a badge, for the table row. */
export function outcomeBadge(row: MergedCompletedRow): OutcomeBadge {
  const exit = String(row.exitCode);
  if (row.outcomeKind === OUTCOME_KIND.WORKER_FAULT) {
    return {
      tone: "fail",
      label: `✕ Worker fault (${exit})`,
      title: `Worker infrastructure fault (exit ${exit})`,
    };
  }
  if (row.outcomeKind === OUTCOME_KIND.COMMAND_FAILED) {
    return {
      tone: "warn",
      label: `▲ Exit ${exit}`,
      title: `Command failed (exit ${exit}) — user lint/check exit`,
    };
  }
  return isPassed(row)
    ? { tone: "pass", label: "● Passed" }
    : { tone: "fail", label: `✕ Exit ${exit}` };
}

/** Row tint: a fault or an unclassified failure is red, an over-typical run amber. */
export function completedRowTone(row: MergedCompletedRow, over: boolean): "fail" | "slow" | null {
  const ok =
    row.outcomeKind === OUTCOME_KIND.OK || (row.outcomeKind === null && row.exitCode === 0);
  if (row.outcomeKind === OUTCOME_KIND.WORKER_FAULT || (!ok && row.outcomeKind === null)) {
    return "fail";
  }
  return over ? "slow" : null;
}
