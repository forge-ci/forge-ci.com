// The Git Ops filter bar's state: five selects and a search box.
//
// Every function returns a new state. Options are part of the state because
// they depend on what was selected when the feed last arrived.
import type { JobsFeed } from "../../git-ops/schemas";
import {
  FILTER_DEFAULTS,
  FILTER_KEYS,
  REF_OPTIONS,
  STATUS_OPTIONS,
  type FilterKey,
} from "../../git-ops/state";

export type FilterOption = readonly [value: string, label: string];

export interface FilterState {
  readonly values: Readonly<Record<FilterKey, string>>;
  readonly options: Readonly<Record<FilterKey, readonly FilterOption[]>>;
  /** The search box as typed. */
  readonly search: string;
}

export const EMPTY_FILTERS: FilterState = {
  values: { org: "", repo: "", host: "", status: "", ref: "" },
  options: { org: [], repo: [], host: [], status: [], ref: [] },
  search: "",
};

function withAll(values: readonly string[]): FilterOption[] {
  return [["", "All"], ...values.map((value): FilterOption => [value, value])];
}

/** A select always offers its current value, even when the feed no longer lists it. */
function including(options: readonly FilterOption[], selected: string): readonly FilterOption[] {
  return options.some(([value]) => value === selected)
    ? options
    : [...options, [selected, selected]];
}

/** The filters as URL parameters. Defaults are left out. */
export function filterQuery(state: FilterState): URLSearchParams {
  const query = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    if (state.values[key] !== FILTER_DEFAULTS[key]) query.set(key, state.values[key]);
  }
  if (state.search.trim() !== "") query.set("q", state.search.trim());
  return query;
}

/**
 * Rebuild options from the feed and select what `selected` asks for. A
 * repository outside the selected organization is dropped.
 */
export function syncFilters(
  state: FilterState,
  feed: JobsFeed | null,
  selected: URLSearchParams,
): FilterState {
  const repos = feed?.repositories ?? [];
  const orgs = [...new Set(repos.map((repo) => repo.split("/")[0] ?? repo))];
  const org = selected.get("org") ?? "";
  const orgRepos = org === "" ? repos : repos.filter((repo) => repo.startsWith(`${org}/`));
  const wantedRepo = selected.get("repo") ?? "";
  const repo =
    org !== "" && wantedRepo !== "" && !wantedRepo.startsWith(`${org}/`) ? "" : wantedRepo;
  const values = {
    org,
    repo,
    host: selected.get("host") ?? "",
    status: selected.get("status") ?? "active",
    ref: selected.get("ref") ?? "",
  };
  return {
    values,
    options: {
      org: including(withAll(orgs), values.org),
      repo: including(withAll(orgRepos), values.repo),
      host: including(withAll(feed?.host_options ?? []), values.host),
      status: including(STATUS_OPTIONS, values.status),
      ref: including(REF_OPTIONS, values.ref),
    },
    search: state.search,
  };
}

const PARAM_LIMITS = [
  ["org", 100],
  ["repo", 200],
  ["host", 150],
] as const;

/** Apply URL parameters, ignoring unknown statuses and refs and over-long values. */
export function filtersFromParams(
  state: FilterState,
  raw: URLSearchParams,
  feed: JobsFeed | null,
): FilterState {
  const params = new URLSearchParams(raw);
  if (!STATUS_OPTIONS.some(([value]) => value === params.get("status"))) params.delete("status");
  if (!REF_OPTIONS.some(([value]) => value === params.get("ref"))) params.delete("ref");
  for (const [key, limit] of PARAM_LIMITS) {
    const value = params.get(key);
    if (value !== null) params.set(key, value.slice(0, limit));
  }
  return { ...syncFilters(state, feed, params), search: (params.get("q") ?? "").slice(0, 200) };
}

export function withFilterValue(state: FilterState, key: FilterKey, value: string): FilterState {
  return {
    ...state,
    values: { ...state.values, [key]: value },
    options: { ...state.options, [key]: including(state.options[key], value) },
  };
}

/** Narrow to one repository, and to its organization. */
export function withRepository(state: FilterState, repo: string): FilterState {
  const org = repo.split("/")[0] ?? "";
  // Only organizations the feed knows can be selected; the repository always can.
  const knownOrg = state.options.org.some(([value]) => value === org) ? org : "";
  return {
    ...state,
    values: { ...state.values, org: knownOrg, repo },
    options: { ...state.options, repo: [[repo, repo]] },
  };
}
