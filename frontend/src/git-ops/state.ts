import { orgKey, scopeKey } from "./org-key";
import { parseDashboardRoute, type GitOpsViewSlug } from "../dashboard-history";
import { MAX_HEARTBEAT_AGE_S, parseJobLocation, type GroupingMode } from "../git-ops-view";
import type { JobsFeed } from "./schemas";

export type AsyncFeedState<T> =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: T }
  | { readonly kind: "stale"; readonly data: T; readonly error: string }
  | { readonly kind: "error"; readonly error: string };

export const FILTER_KEYS = ["org", "repo", "host", "status", "ref"] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

export const FILTER_DEFAULTS: Readonly<Record<FilterKey, string>> = {
  org: "",
  repo: "",
  host: "",
  status: "active",
  ref: "",
};

export const FILTER_LABELS: Readonly<Record<FilterKey, string>> = {
  org: "Org",
  repo: "Repo",
  host: "Host",
  status: "Status",
  ref: "Ref",
};

export const STATUS_OPTIONS = [
  ["active", "Active"],
  ["running", "Running"],
  ["queued", "Queued"],
  ["over_typical", "Over typical"],
  ["failed", "Failed (1h)"],
  ["finished", "Recently finished (15m ok · 1h failed)"],
] as const;

export const REF_OPTIONS = [
  ["", "All"],
  ["main", "main"],
  ["merge_group", "Merge queue"],
  ["pr", "Pull request"],
  ["branch", "Branch"],
] as const;

export interface GroupDisclosureState {
  readonly opened: Set<string>;
  readonly collapsed: Set<string>;
  showQueue: boolean;
  groupMode: GroupingMode;
}

export function createGroupDisclosureState(urlHref: string): GroupDisclosureState {
  const route = parseDashboardRoute(urlHref);
  const mode = route.params.get("group") === "org" ? "org" : "host";
  return {
    opened: new Set<string>(),
    collapsed: new Set<string>(),
    showQueue: false,
    groupMode: mode,
  };
}

export function persistGroupMode(mode: GroupingMode): void {
  const url = new URL(window.location.href);
  if (url.hash !== "") return;
  if (mode === "host") url.searchParams.delete("group");
  else url.searchParams.set("group", mode);
  window.history.replaceState(window.history.state, "", url);
}

export function jobKey(job: { readonly repo: string; readonly id: number }): string {
  return `${job.repo}#${String(job.id)}`;
}

export function collectActiveDisclosureKeys(data: JobsFeed): Set<string> {
  const keys = new Set<string>();
  for (const repo of data.repositories) {
    const org = repo.split("/")[0] ?? repo;
    keys.add(`org:${org.toLowerCase()}`);
  }
  for (const host of data.host_options) {
    keys.add(`host:${host}`);
  }
  for (const host of data.hosts ?? []) {
    keys.add(`host:${host.host}`);
  }
  for (const job of data.jobs) {
    const org = job.repo.split("/")[0] ?? job.repo;
    const { host } = parseJobLocation(job);
    keys.add(`org:${org.toLowerCase()}`);
    keys.add(`host:${host}`);
    keys.add(orgKey(host, org));
    keys.add(scopeKey(host, `${org}/${job.repo.split("/")[1] ?? job.repo}`));
  }
  return keys;
}

export function pruneDisclosureState(
  state: GroupDisclosureState,
  activeKeys: ReadonlySet<string>,
): void {
  for (const key of state.opened) {
    if (!activeKeys.has(key)) state.opened.delete(key);
  }
  for (const key of state.collapsed) {
    if (!activeKeys.has(key)) state.collapsed.delete(key);
  }
}

export const VIEW_TO_TAB: Readonly<Record<string, string>> = {
  jobs: "gitops-jobs",
  fleet: "gitops-hosts",
  audit: "gitops-audit",
};

export const TAB_TO_VIEW: Readonly<Record<string, GitOpsViewSlug>> = {
  "gitops-jobs": "jobs",
  "gitops-hosts": "fleet",
  "gitops-audit": "audit",
};

export function formatJobsTabLabel(data: JobsFeed): string {
  const active = data.filtered_summary ?? data.summary;
  const count = active.running + active.queued;
  const total = data.summary.running + data.summary.queued;
  if (data.observed_at === null) return "Jobs";
  return data.filtered_summary !== null
    ? `Jobs ${String(count)}/${String(total)}`
    : `Jobs ${String(count)}`;
}

export function buildStatusNotices(data: JobsFeed): string[] {
  const notices: string[] = [];
  if (data.observed_at === null) {
    notices.push("Waiting for the GitHub Actions collector.");
  } else if (data.now - data.observed_at > 360) {
    notices.push("Collector data is stale. Showing the last snapshot.");
  }
  if (data.limited_repositories.length > 0) {
    notices.push(
      `${String(data.limited_repositories.length)} of ${String(data.repositories.length)} repositories have stale or incomplete data.`,
    );
  }
  if (data.hosts?.some((host) => host.age_s <= MAX_HEARTBEAT_AGE_S) !== true) {
    notices.push("Signal host capacity is unavailable.");
  }
  return notices;
}
