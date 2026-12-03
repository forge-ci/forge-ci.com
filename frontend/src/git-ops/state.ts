import type { GroupingMode } from "../git-ops-view";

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
  const mode = new URL(urlHref).searchParams.get("group") === "host" ? "host" : "org";
  return {
    opened: new Set<string>(),
    collapsed: new Set<string>(),
    showQueue: false,
    groupMode: mode,
  };
}

export function persistGroupMode(mode: GroupingMode): void {
  const url = new URL(window.location.href);
  if (mode === "org") url.searchParams.delete("group");
  else url.searchParams.set("group", mode);
  window.history.replaceState(window.history.state, "", url);
}

export function jobKey(job: { readonly repo: string; readonly id: number }): string {
  return `${job.repo}#${String(job.id)}`;
}
