import { FilterBar, type FilterBarProps } from "../app/git-ops/filter-bar";
import {
  EMPTY_FILTERS,
  filterQuery,
  filtersFromParams,
  syncFilters,
  withFilterValue,
  withRepository,
  type FilterState,
} from "../app/git-ops/filter-model";
import { mountIsland, type Island } from "../app/island";
import { FILTERS } from "../app/ui/dashboard";
import { parseDashboardRoute } from "../dashboard-history";
import { node } from "../git-ops-dom";
import type { JobsFeed } from "./schemas";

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
  dispose(): void;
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

/**
 * Holds the filter state and renders it through the React view. The Git Ops
 * controller reads the state synchronously (`query()`, `statusValue()`), so it
 * lives here and not in React.
 */
class FilterBarController implements FilterBarHandle {
  readonly element = node("div");
  private readonly view: Island<FilterBarProps>;
  private readonly getFeed: () => JobsFeed | null;
  private readonly onChange: (source: FilterChangeSource) => void;
  private state: FilterState = EMPTY_FILTERS;

  constructor(getFeed: () => JobsFeed | null, onChange: (source: FilterChangeSource) => void) {
    this.getFeed = getFeed;
    this.onChange = onChange;
    this.element.className = FILTERS;
    this.element.dataset["opsRegion"] = "filters";
    this.view = mountIsland(this.element, FilterBar);
    this.render();
  }

  private render(): void {
    this.view.render({
      state: this.state,
      onSelect: (key, value) => {
        this.state = withFilterValue(this.state, key, value);
        // A new organization changes which repositories are offered.
        if (key === "org") this.state = syncFilters(this.state, this.getFeed(), this.query());
        this.render();
        this.onChange("select");
      },
      onSearch: (text) => {
        this.state = { ...this.state, search: text };
        this.render();
        this.onChange("search");
      },
      onClear: () => {
        this.state = syncFilters(
          { ...this.state, search: "" },
          this.getFeed(),
          new URLSearchParams(),
        );
        this.render();
        this.onChange("clear");
      },
    });
  }

  readonly statusValue = (): string => this.state.values.status;

  setStatus(next: string): void {
    this.state = withFilterValue(this.state, "status", next);
    this.render();
  }

  setRepo(repo: string): void {
    this.state = withRepository(this.state, repo);
    this.render();
  }

  query(): URLSearchParams {
    return filterQuery(this.state);
  }

  syncFromFeed(feed: JobsFeed | null, selected: URLSearchParams): void {
    this.state = syncFilters(this.state, feed, selected);
    this.render();
  }

  readFromParams(params: URLSearchParams, feed: JobsFeed | null): void {
    this.state = filtersFromParams(this.state, params, feed);
    this.render();
  }

  readFromUrl(feed: JobsFeed | null): void {
    this.readFromParams(parseDashboardRoute(window.location.href).params, feed);
  }

  writeToUrl(): void {
    // The view derives the Clear button and the active chips from the state.
  }

  focusSearch(): void {
    const search = this.element.querySelector('input[type="search"]');
    if (search instanceof HTMLInputElement) search.focus();
  }

  dispose(): void {
    this.view.unmount();
  }
}

export function createFilterBar(
  getFeed: () => JobsFeed | null,
  onChange: (source: FilterChangeSource) => void,
): FilterBarHandle {
  return new FilterBarController(getFeed, onChange);
}
