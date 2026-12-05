import { parseDashboardRoute } from "../dashboard-history";
import { node, option } from "../git-ops-dom";
import type { JobsFeed } from "./schemas";
import {
  FILTER_DEFAULTS,
  FILTER_KEYS,
  FILTER_LABELS,
  REF_OPTIONS,
  STATUS_OPTIONS,
  type FilterKey,
} from "./state";

export interface FilterBarHandle {
  readonly element: HTMLElement;
  readonly statusValue: () => string;
  setStatus(next: string): void;
  setRepo(repo: string): void;
  query(): URLSearchParams;
  syncFromFeed(feed: JobsFeed | null, selected: URLSearchParams): void;
  readFromParams(params: URLSearchParams, feed: JobsFeed | null): void;
  readFromUrl(feed: JobsFeed | null): void;
  writeToUrl(): void;
  focusSearch(): void;
}

function updateSelectOptions(
  select: HTMLSelectElement,
  values: readonly (readonly [string, string])[],
  selected: string,
): void {
  const options = [...values];
  if (!values.some(([value]) => value === selected)) options.push([selected, selected]);
  if (
    options.length !== select.options.length ||
    options.some(([value, label], index) => {
      const existing = select.options.item(index);
      return existing?.value !== value || existing.textContent !== label;
    })
  ) {
    select.replaceChildren(...options.map(([value, label]) => option(value, label)));
  }
  select.value = selected;
}

function withAll(values: readonly string[]): [string, string][] {
  return [["", "All"], ...values.map((value): [string, string] => [value, value])];
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

export function attachSearchShortcut(
  root: HTMLElement,
  jobsPanel: HTMLElement,
  focusSearch: () => void,
): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!root.isConnected) {
      document.removeEventListener("keydown", onKeyDown);
      return;
    }
    if (
      event.key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      jobsPanel.closest("[hidden]") !== null ||
      isEditableTarget(event.target)
    ) {
      return;
    }
    event.preventDefault();
    focusSearch();
  };
  document.addEventListener("keydown", onKeyDown);
  return (): void => {
    document.removeEventListener("keydown", onKeyDown);
  };
}

export type FilterChangeSource = "search" | "select" | "clear";

class FilterBar implements FilterBarHandle {
  readonly element: HTMLElement;
  private readonly selects: Record<FilterKey, HTMLSelectElement>;
  private readonly chips = new Map<FilterKey, HTMLLabelElement>();
  private readonly search: HTMLInputElement;
  private readonly clear: HTMLButtonElement;

  constructor(getFeed: () => JobsFeed | null, onChange: (source: FilterChangeSource) => void) {
    this.element = node("div");
    this.element.className = "ops-filters";
    this.element.dataset["opsRegion"] = "filters";
    this.selects = {
      org: node("select"),
      repo: node("select"),
      host: node("select"),
      status: node("select"),
      ref: node("select"),
    };
    for (const key of FILTER_KEYS) {
      const chip = node("label", FILTER_LABELS[key]);
      chip.append(this.selects[key]);
      this.chips.set(key, chip);
      this.element.append(chip);
    }
    this.search = node("input");
    this.search.type = "search";
    this.search.placeholder = "Search jobs (/) · repo: job: actor:";
    this.search.title =
      "Filter qualifiers: repo:, job:, actor:, workflow:, ref:, host: (press / to focus)";
    this.search.setAttribute("aria-label", "Search jobs");
    this.search.maxLength = 200;
    this.clear = node("button", "Clear filters");
    this.clear.type = "button";
    this.element.append(this.search, this.clear);
    this.bindEvents(getFeed, onChange);
  }

  private bindEvents(
    getFeed: () => JobsFeed | null,
    onChange: (source: FilterChangeSource) => void,
  ): void {
    this.selects.org.addEventListener("change", () => {
      this.syncFromFeed(getFeed(), this.query());
      onChange("select");
    });
    for (const key of FILTER_KEYS) {
      if (key !== "org") {
        this.selects[key].addEventListener("change", () => {
          onChange("select");
        });
      }
    }
    this.search.addEventListener("input", () => {
      onChange("search");
    });
    this.clear.addEventListener("click", () => {
      this.syncFromFeed(getFeed(), new URLSearchParams());
      this.search.value = "";
      onChange("clear");
    });
  }

  private syncActiveChips(): void {
    for (const key of FILTER_KEYS) {
      const chip = this.chips.get(key);
      if (chip !== undefined) {
        chip.dataset["active"] = String(this.selects[key].value !== FILTER_DEFAULTS[key]);
      }
    }
  }

  readonly statusValue = (): string => this.selects.status.value;

  setStatus(next: string): void {
    this.selects.status.value = next;
    this.clear.hidden = this.query().size === 0;
    this.syncActiveChips();
  }

  setRepo(repo: string): void {
    const org = repo.split("/")[0] ?? "";
    const params = this.query();
    if (org !== "") params.set("org", org);
    params.set("repo", repo);
    this.selects.org.value = org;
    updateSelectOptions(this.selects.repo, [[repo, repo]], repo);
    this.selects.repo.value = repo;
    this.clear.hidden = this.query().size === 0;
    this.syncActiveChips();
  }

  query(): URLSearchParams {
    const values = new URLSearchParams();
    for (const key of FILTER_KEYS) {
      if (this.selects[key].value !== FILTER_DEFAULTS[key]) {
        values.set(key, this.selects[key].value);
      }
    }
    if (this.search.value.trim() !== "") values.set("q", this.search.value.trim());
    return values;
  }

  syncFromFeed(feed: JobsFeed | null, selected: URLSearchParams): void {
    const repos = feed?.repositories ?? [];
    const orgs = [...new Set(repos.map((repo) => repo.split("/")[0] ?? repo))];
    const selectedOrg = selected.get("org") ?? "";
    const filteredRepos =
      selectedOrg === "" ? repos : repos.filter((repo) => repo.startsWith(`${selectedOrg}/`));
    const selectedRepo = selected.get("repo") ?? "";
    const resolvedRepo =
      selectedOrg !== "" && selectedRepo !== "" && !selectedRepo.startsWith(`${selectedOrg}/`)
        ? ""
        : selectedRepo;
    updateSelectOptions(this.selects.org, withAll(orgs), selectedOrg);
    updateSelectOptions(this.selects.repo, withAll(filteredRepos), resolvedRepo);
    updateSelectOptions(
      this.selects.host,
      withAll(feed?.host_options ?? []),
      selected.get("host") ?? "",
    );
    updateSelectOptions(this.selects.status, STATUS_OPTIONS, selected.get("status") ?? "active");
    updateSelectOptions(this.selects.ref, REF_OPTIONS, selected.get("ref") ?? "");
    this.clear.hidden = this.query().size === 0;
    this.syncActiveChips();
  }

  readFromParams(raw: URLSearchParams, feed: JobsFeed | null): void {
    const values = new URLSearchParams(raw);
    if (!STATUS_OPTIONS.some(([value]) => value === values.get("status"))) values.delete("status");
    if (!REF_OPTIONS.some(([value]) => value === values.get("ref"))) values.delete("ref");
    for (const [key, limit] of [
      ["org", 100],
      ["repo", 200],
      ["host", 150],
    ] as const) {
      const value = values.get(key);
      if (value !== null) values.set(key, value.slice(0, limit));
    }
    this.syncFromFeed(feed, values);
    this.search.value = (values.get("q") ?? "").slice(0, 200);
    this.clear.hidden = this.query().size === 0;
  }

  readFromUrl(feed: JobsFeed | null): void {
    const route = parseDashboardRoute(window.location.href);
    this.readFromParams(route.params, feed);
  }

  writeToUrl(): void {
    const values = this.query();
    this.clear.hidden = values.size === 0;
    this.syncActiveChips();
  }

  focusSearch(): void {
    this.search.focus();
  }
}

export function createFilterBar(
  getFeed: () => JobsFeed | null,
  onChange: (source: FilterChangeSource) => void,
): FilterBarHandle {
  return new FilterBar(getFeed, onChange);
}
