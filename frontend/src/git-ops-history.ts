import { fetchValidatedJson } from "./api-validate";
import { duration } from "./format";
import { node, table } from "./git-ops-dom";
import { createPoller } from "./git-ops-poller";
import {
  GitOpsFeedSchema,
  type GitOpsHistoryFeed,
  type GitOpsHistoryJob,
  type GitOpsHistoryRepo,
  type GitOpsRunnerEvent,
} from "./git-ops/schemas";
import styles from "./git-ops.module.css";
import { formatClock, formatDateTimeTooltip, fromUnixSeconds } from "./time";

const DEFAULT_EVENTS_LIMIT = 30;
export const MAX_ALL_EVENTS = 500;
const SEARCH_DEBOUNCE_MS = 150;
const MAX_CORRELATION_S = 300;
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

interface ResolvedRunnerEvent {
  readonly event: GitOpsRunnerEvent;
  readonly repo: string;
  readonly searchText: string;
}

const COVERAGE_CLASSES: Readonly<Record<"current" | "partial" | "stale", string>> = {
  current: styles.opsCoverageCurrent,
  partial: styles.opsCoveragePartial,
  stale: styles.opsCoverageStale,
};

function percentile(numbers: number[], fraction: number): string {
  numbers.sort((a, b) => a - b);
  const result = numbers[Math.ceil(numbers.length * fraction) - 1];
  return result === undefined ? "—" : duration(result);
}

function coveragePill(kind: "current" | "partial" | "stale", label: string): HTMLElement {
  const pill = node("span", label);
  pill.className = `${styles.opsCoveragePill} ${COVERAGE_CLASSES[kind]}`;
  return pill;
}

function buildRepositoryTable(repos: readonly GitOpsHistoryRepo[], nowS: number): HTMLElement {
  if (repos.length === 0) return node("p", "No repositories match the current filter.");
  return table(
    ["Repository", "Running", "Waiting", "Dell", "Completed", "Failed", "p95 runtime", "Coverage"],
    repos.map((repo) => {
      const isFresh = repo.observed_at !== null && nowS - repo.observed_at <= 360;
      const active = repo.jobs.filter(isRunning);
      const completed = repo.jobs.filter(
        (job) => job.completed_at !== null && nowS - job.completed_at <= 86400,
      );
      const durations = completed.flatMap((j) =>
        j.conclusion !== "success" || j.started_at === null || j.completed_at === null
          ? []
          : [Math.max(0, j.completed_at - j.started_at)],
      );
      const link = node("a", repo.name);
      link.href = `https://github.com/${repo.name}/actions`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.setAttribute("aria-label", `GitHub Actions for ${repo.name}`);
      return [
        link,
        String(active.length),
        String(repo.jobs.filter(isWaiting).length),
        String(active.filter((j) => j.placement === "Dell").length),
        String(completed.length),
        String(completed.filter(isFailed).length),
        percentile(durations, 0.95),
        !isFresh
          ? coveragePill("stale", "Stale")
          : repo.partial
            ? coveragePill("partial", "Partial")
            : coveragePill("current", "Current"),
      ];
    }),
  );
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

function resolveRunnerEvents(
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

function buildEventsTable(
  visibleEvents: readonly ResolvedRunnerEvent[],
  term: string,
): HTMLElement {
  if (visibleEvents.length === 0) {
    return node(
      "p",
      term === ""
        ? "Waiting for lifecycle events from the runners."
        : "No runner events match the current filter.",
    );
  }
  return table(
    ["Time", "Repository", "Host", "Runner", "Job", "Event"],
    visibleEvents.map(({ event, repo }) => {
      const observedMs = fromUnixSeconds(event.observed_at);
      const timeEl = node("span", formatClock(observedMs));
      timeEl.title = formatDateTimeTooltip(observedMs);
      return [
        timeEl,
        repo,
        event.host,
        event.runner,
        event.job,
        event.result === null ? event.phase : `${event.phase} · ${event.result}`,
      ];
    }),
  );
}

function formatEventsFooterNote(total: number, showAll: boolean): string {
  if (!showAll) {
    return `Showing latest ${String(DEFAULT_EVENTS_LIMIT)} of ${String(total)} events`;
  }
  if (total > MAX_ALL_EVENTS) {
    return `Showing latest ${String(MAX_ALL_EVENTS)} of ${String(total)} events (capped at ${String(MAX_ALL_EVENTS)} — use search to filter)`;
  }
  return `Showing all ${String(total)} events`;
}

function formatEventsToggleLabel(total: number, showAll: boolean): string {
  if (showAll) return `Show latest ${String(DEFAULT_EVENTS_LIMIT)}`;
  return total > MAX_ALL_EVENTS
    ? `Show up to ${String(MAX_ALL_EVENTS)}`
    : `Show all ${String(total)}`;
}

function renderEventsFooter(
  footer: HTMLElement,
  total: number,
  showAll: boolean,
  onToggle: () => void,
): void {
  footer.replaceChildren();
  if (total <= DEFAULT_EVENTS_LIMIT) return;
  const note = node("span", formatEventsFooterNote(total, showAll));
  note.className = styles.opsStatus;
  const toggle = node("button", formatEventsToggleLabel(total, showAll));
  toggle.type = "button";
  toggle.addEventListener("click", onToggle);
  footer.append(note, toggle);
}

export interface GitOpsHistoryOptions {
  readonly isPaused?: () => boolean;
}

export interface GitOpsHistoryHandle {
  notify(): void;
  dispose(): void;
}

class GitOpsHistoryController implements GitOpsHistoryHandle {
  private readonly root: HTMLElement;
  private readonly status = node("p", "Loading GitOps history…");
  private readonly alertBanner = node("div");
  private readonly alertText = node("span");
  private readonly filterBar = node("div");
  private readonly search = node("input");
  private readonly repoSection = node("section");
  private readonly repositories = node("div");
  private readonly eventSection = node("section");
  private readonly events = node("div");
  private readonly eventFooter = node("div");
  private readonly poller: ReturnType<typeof createPoller>;
  private latestFeed: GitOpsHistoryFeed | null = null;
  private resolvedEvents: readonly ResolvedRunnerEvent[] = [];
  private showAllEvents = false;
  private searchTimer: number | undefined;
  private disposed = false;

  constructor(root: HTMLElement, options?: GitOpsHistoryOptions) {
    this.root = root;
    root.dataset["opsRegion"] = "audit";
    const isPaused = options?.isPaused ?? ((): boolean => false);
    this.status.className = styles.opsStatus;
    this.status.setAttribute("role", "status");
    this.alertBanner.className = styles.opsAlert;
    this.alertBanner.setAttribute("role", "alert");
    this.alertBanner.hidden = true;
    const retryButton = node("button", "Retry");
    retryButton.type = "button";
    this.alertBanner.append(this.alertText, retryButton);
    this.filterBar.className = "ops-filters";
    this.filterBar.hidden = true;
    this.search.type = "search";
    this.search.placeholder = "Filter repositories and runner events…";
    this.search.setAttribute("aria-label", "Filter audit repositories and events");
    this.search.maxLength = 120;
    this.filterBar.append(this.search);
    this.repoSection.hidden = true;
    this.repoSection.append(node("h3", "Repository metrics"), this.repositories);
    this.eventSection.hidden = true;
    this.eventFooter.className = styles.opsAuditFooter;
    this.eventSection.append(node("h3", "Runner event history"), this.events, this.eventFooter);
    root.append(this.status, this.alertBanner, this.filterBar, this.repoSection, this.eventSection);

    this.search.addEventListener("input", () => {
      if (this.disposed) return;
      this.clearSearchTimer();
      this.searchTimer = window.setTimeout(() => {
        this.searchTimer = undefined;
        if (!this.disposed && this.latestFeed !== null) this.renderFeed(this.latestFeed);
      }, SEARCH_DEBOUNCE_MS);
    });
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.poller = createPoller({
      panel: root,
      intervalMs: 30_000,
      isPaused,
      run: (signal) => this.refresh(signal),
    });
    retryButton.addEventListener("click", () => {
      this.poller.triggerNow({ abortInFlight: true, ignorePause: true });
    });
  }

  private clearSearchTimer(): void {
    window.clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
  }

  private readonly onVisibilityChange = (): void => {
    if (!this.root.isConnected || this.disposed) {
      this.dispose();
      return;
    }
    if (document.visibilityState !== "visible") this.clearSearchTimer();
  };

  private renderFeed(feed: GitOpsHistoryFeed): void {
    const nowS = feed.now ?? Date.now() / 1000;
    const term = this.search.value.trim().toLowerCase();
    const repoRows = feed.actions?.repositories ?? [];
    const filteredRepos =
      term === "" ? repoRows : repoRows.filter((repo) => repo.name.toLowerCase().includes(term));
    this.status.textContent =
      "Recent history samples up to 12 completed workflow runs per repository in the last 24 hours.";
    this.repositories.replaceChildren(buildRepositoryTable(filteredRepos, nowS));
    const lifecycle =
      term === ""
        ? this.resolvedEvents
        : this.resolvedEvents.filter((entry) => entry.searchText.includes(term));
    const limit = this.showAllEvents ? MAX_ALL_EVENTS : DEFAULT_EVENTS_LIMIT;
    this.events.replaceChildren(buildEventsTable(lifecycle.slice(0, limit), term));
    renderEventsFooter(this.eventFooter, lifecycle.length, this.showAllEvents, () => {
      this.showAllEvents = !this.showAllEvents;
      if (this.latestFeed !== null) this.renderFeed(this.latestFeed);
    });
    this.filterBar.hidden = false;
    this.repoSection.hidden = false;
    this.eventSection.hidden = false;
    this.alertBanner.hidden = true;
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    try {
      const feed = await fetchValidatedJson("/api/git-ops", GitOpsFeedSchema, { signal });
      if (signal.aborted || this.disposed) return;
      this.latestFeed = feed;
      this.resolvedEvents = resolveRunnerEvents(
        feed.runner_events,
        feed.actions?.repositories ?? [],
      );
      this.renderFeed(feed);
    } catch {
      if (signal.aborted || this.disposed) return;
      this.alertBanner.hidden = false;
      this.alertText.textContent =
        this.latestFeed !== null
          ? "GitOps history could not be refreshed. Showing the last known snapshot."
          : "GitOps history could not be loaded.";
      if (this.latestFeed === null) this.status.textContent = "";
    }
  }

  notify(): void {
    if (!this.disposed) this.poller.notify();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearSearchTimer();
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.poller.dispose();
  }
}

export function mountGitOpsHistory(
  root: HTMLElement,
  options?: GitOpsHistoryOptions,
): GitOpsHistoryHandle {
  return new GitOpsHistoryController(root, options);
}
