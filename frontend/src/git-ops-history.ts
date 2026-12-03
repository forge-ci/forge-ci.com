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
const isRunning = (job: GitOpsHistoryJob): boolean => job.status === "in_progress";
const isWaiting = (job: GitOpsHistoryJob): boolean => job.status !== "completed" && !isRunning(job);
const isFailed = (job: GitOpsHistoryJob): boolean =>
  job.conclusion === "failure" || job.conclusion === "timed_out";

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

function resolveEventRepository(
  event: GitOpsRunnerEvent,
  repos: readonly GitOpsHistoryRepo[],
): string {
  if (event.repo !== null && event.repo !== "") return event.repo;
  const runner = `${event.host}-${event.runner.replace("-runner-", "-")}`;
  const candidates = repos.flatMap((repo) =>
    repo.jobs.flatMap((job) => {
      const time = event.phase === "started" ? job.started_at : job.completed_at;
      if (job.runner !== runner || job.name !== event.job || time === null) return [];
      return [{ name: repo.name, distance: Math.abs(event.observed_at - time) }];
    }),
  );
  candidates.sort((a, b) => a.distance - b.distance);
  const match = candidates[0];
  return match !== undefined && match.distance <= 300 ? match.name : "—";
}

function buildEventsTable(
  visibleEvents: readonly GitOpsRunnerEvent[],
  repos: readonly GitOpsHistoryRepo[],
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
    visibleEvents.map((event) => {
      const observedMs = fromUnixSeconds(event.observed_at);
      const timeEl = node("span", formatClock(observedMs));
      timeEl.title = formatDateTimeTooltip(observedMs);
      return [
        timeEl,
        resolveEventRepository(event, repos),
        event.host,
        event.runner,
        event.job,
        event.result === null ? event.phase : `${event.phase} · ${event.result}`,
      ];
    }),
  );
}

function renderEventsFooter(
  footer: HTMLElement,
  total: number,
  showAll: boolean,
  onToggle: () => void,
): void {
  footer.replaceChildren();
  if (total <= DEFAULT_EVENTS_LIMIT) return;
  const note = node(
    "span",
    showAll
      ? `Showing all ${String(total)} events`
      : `Showing latest ${String(DEFAULT_EVENTS_LIMIT)} of ${String(total)} events`,
  );
  note.className = styles.opsStatus;
  const toggle = node(
    "button",
    showAll ? `Show latest ${String(DEFAULT_EVENTS_LIMIT)}` : `Show all ${String(total)}`,
  );
  toggle.type = "button";
  toggle.addEventListener("click", onToggle);
  footer.append(note, toggle);
}

export interface GitOpsHistoryOptions {
  readonly isPaused?: () => boolean;
}

export interface GitOpsHistoryHandle {
  notify(): void;
}

class GitOpsHistoryController implements GitOpsHistoryHandle {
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
  private showAllEvents = false;

  constructor(root: HTMLElement, options?: GitOpsHistoryOptions) {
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
      if (this.latestFeed !== null) this.renderFeed(this.latestFeed);
    });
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

  private renderFeed(feed: GitOpsHistoryFeed): void {
    const nowS = feed.now ?? Date.now() / 1000;
    const term = this.search.value.trim().toLowerCase();
    const repoRows = feed.actions?.repositories ?? [];
    const filteredRepos =
      term === "" ? repoRows : repoRows.filter((repo) => repo.name.toLowerCase().includes(term));
    this.status.textContent =
      "Recent history samples up to 12 completed workflow runs per repository in the last 24 hours.";
    this.repositories.replaceChildren(buildRepositoryTable(filteredRepos, nowS));
    const lifecycle = feed.runner_events.filter((event) => {
      if (term === "") return true;
      const repoName = resolveEventRepository(event, repoRows);
      return `${repoName} ${event.host} ${event.runner} ${event.job} ${event.phase} ${event.result ?? ""}`
        .toLowerCase()
        .includes(term);
    });
    const visible = this.showAllEvents ? lifecycle : lifecycle.slice(0, DEFAULT_EVENTS_LIMIT);
    this.events.replaceChildren(buildEventsTable(visible, repoRows, term));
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
      if (signal.aborted) return;
      this.latestFeed = feed;
      this.renderFeed(feed);
    } catch {
      if (signal.aborted) return;
      this.alertBanner.hidden = false;
      this.alertText.textContent =
        this.latestFeed !== null
          ? "GitOps history could not be refreshed. Showing the last known snapshot."
          : "GitOps history could not be loaded.";
      if (this.latestFeed === null) this.status.textContent = "";
    }
  }

  notify(): void {
    this.poller.notify();
  }
}

export function mountGitOpsHistory(
  root: HTMLElement,
  options?: GitOpsHistoryOptions,
): GitOpsHistoryHandle {
  return new GitOpsHistoryController(root, options);
}
