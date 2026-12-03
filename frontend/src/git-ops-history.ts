import { duration } from "./format";
import { node, table } from "./git-ops-dom";
import { createPoller } from "./git-ops-poller";
import styles from "./git-ops.module.css";
import { formatClock, formatDateTimeTooltip, fromUnixSeconds } from "./time";

interface Job {
  readonly id: number;
  readonly run_id: number;
  readonly attempt: number;
  readonly workflow: string | null;
  readonly title: string;
  readonly branch: string | null;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly runner: string | null;
  readonly placement: string;
  readonly created_at: number;
  readonly started_at: number | null;
  readonly completed_at: number | null;
  readonly steps: readonly (readonly [string, string, string | null])[];
}

interface Repository {
  readonly name: string;
  readonly observed_at: number | null;
  readonly partial: boolean;
  readonly jobs: readonly Job[];
}

interface Snapshot {
  readonly observed_at: number;
  readonly repositories: readonly Repository[];
}

interface RunnerEvent {
  readonly host: string;
  readonly repo?: string | null;
  readonly runner: string;
  readonly job: string;
  readonly phase: string;
  readonly result: string | null;
  readonly observed_at: number;
}

interface Feed {
  readonly now?: number | null;
  readonly actions: Snapshot | null;
  readonly runner_events: readonly RunnerEvent[];
}

const DEFAULT_EVENTS_LIMIT = 30;
const running = (job: Job): boolean => job.status === "in_progress";
const waiting = (job: Job): boolean => job.status !== "completed" && !running(job);
const failed = (job: Job): boolean =>
  job.conclusion === "failure" || job.conclusion === "timed_out";

function percentile(numbers: number[], fraction: number): string {
  numbers.sort((a, b) => a - b);
  const result = numbers[Math.ceil(numbers.length * fraction) - 1];
  return result === undefined ? "—" : duration(result);
}

const COVERAGE_CLASSES: Record<"current" | "partial" | "stale", string> = {
  current: styles.opsCoverageCurrent,
  partial: styles.opsCoveragePartial,
  stale: styles.opsCoverageStale,
};

function coveragePill(kind: "current" | "partial" | "stale", label: string): HTMLElement {
  const pill = node("span", label);
  pill.className = `${styles.opsCoveragePill} ${COVERAGE_CLASSES[kind]}`;
  return pill;
}

export interface GitOpsHistoryOptions {
  readonly isPaused?: () => boolean;
}

export interface GitOpsHistoryHandle {
  notify(): void;
}

export function mountGitOpsHistory(
  root: HTMLElement,
  options?: GitOpsHistoryOptions,
): GitOpsHistoryHandle {
  const isPaused = options?.isPaused ?? ((): boolean => false);
  const status = node("p", "Loading GitOps history…");
  status.className = styles.opsStatus;
  status.setAttribute("role", "status");

  const alertBanner = node("div");
  alertBanner.className = styles.opsAlert;
  alertBanner.setAttribute("role", "alert");
  alertBanner.hidden = true;
  const alertText = node("span");
  const retryButton = node("button", "Retry");
  retryButton.type = "button";
  alertBanner.append(alertText, retryButton);

  const filterBar = node("div");
  filterBar.className = "ops-filters";
  filterBar.hidden = true;
  const search = node("input");
  search.type = "search";
  search.placeholder = "Filter repositories and runner events…";
  search.setAttribute("aria-label", "Filter audit repositories and events");
  search.maxLength = 120;
  filterBar.append(search);

  const repoSection = node("section");
  repoSection.hidden = true;
  const repositories = node("div");
  repoSection.append(node("h3", "Repository metrics"), repositories);

  const eventSection = node("section");
  eventSection.hidden = true;
  const events = node("div");
  const eventFooter = node("div");
  eventFooter.className = styles.opsAuditFooter;
  eventSection.append(node("h3", "Runner event history"), events, eventFooter);

  root.append(status, alertBanner, filterBar, repoSection, eventSection);

  let latestFeed: Feed | null = null;
  let showAllEvents = false;

  function renderFeed(feed: Feed): void {
    const nowS = feed.now ?? Date.now() / 1000;
    const term = search.value.trim().toLowerCase();
    const repositoryRows = feed.actions?.repositories ?? [];
    const filteredRepos =
      term === ""
        ? repositoryRows
        : repositoryRows.filter((repo) => repo.name.toLowerCase().includes(term));

    status.textContent =
      "Recent history samples up to 12 completed workflow runs per repository in the last 24 hours.";
    repositories.replaceChildren(
      filteredRepos.length === 0
        ? node("p", "No repositories match the current filter.")
        : table(
            [
              "Repository",
              "Running",
              "Waiting",
              "Dell",
              "Completed",
              "Failed",
              "p95 runtime",
              "Coverage",
            ],
            filteredRepos.map((repo) => {
              const isFresh = repo.observed_at !== null && nowS - repo.observed_at <= 360;
              const active = repo.jobs.filter(running);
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
                String(repo.jobs.filter(waiting).length),
                String(active.filter((j) => j.placement === "Dell").length),
                String(completed.length),
                String(completed.filter(failed).length),
                percentile(durations, 0.95),
                !isFresh
                  ? coveragePill("stale", "Stale")
                  : repo.partial
                    ? coveragePill("partial", "Partial")
                    : coveragePill("current", "Current"),
              ];
            }),
          ),
    );

    function eventRepository(event: RunnerEvent): string {
      if (event.repo !== undefined && event.repo !== null && event.repo !== "") {
        return event.repo;
      }
      const runner = `${event.host}-${event.runner.replace("-runner-", "-")}`;
      const candidates = repositoryRows.flatMap((repo) =>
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

    const lifecycle = feed.runner_events.filter((event) => {
      if (term === "") return true;
      const repoName = eventRepository(event);
      return `${repoName} ${event.host} ${event.runner} ${event.job} ${event.phase} ${event.result ?? ""}`
        .toLowerCase()
        .includes(term);
    });
    const visibleEvents = showAllEvents ? lifecycle : lifecycle.slice(0, DEFAULT_EVENTS_LIMIT);
    events.replaceChildren(
      lifecycle.length === 0
        ? node(
            "p",
            term === ""
              ? "Waiting for lifecycle events from the runners."
              : "No runner events match the current filter.",
          )
        : table(
            ["Time", "Repository", "Host", "Runner", "Job", "Event"],
            visibleEvents.map((event) => {
              const observedMs = fromUnixSeconds(event.observed_at);
              const timeEl = node("span", formatClock(observedMs));
              timeEl.title = formatDateTimeTooltip(observedMs);
              return [
                timeEl,
                eventRepository(event),
                event.host,
                event.runner,
                event.job,
                event.result === null ? event.phase : `${event.phase} · ${event.result}`,
              ];
            }),
          ),
    );
    eventFooter.replaceChildren();
    if (lifecycle.length > DEFAULT_EVENTS_LIMIT) {
      const note = node(
        "span",
        showAllEvents
          ? `Showing all ${String(lifecycle.length)} events`
          : `Showing latest ${String(DEFAULT_EVENTS_LIMIT)} of ${String(lifecycle.length)} events`,
      );
      note.className = styles.opsStatus;
      const toggle = node(
        "button",
        showAllEvents
          ? `Show latest ${String(DEFAULT_EVENTS_LIMIT)}`
          : `Show all ${String(lifecycle.length)}`,
      );
      toggle.type = "button";
      toggle.addEventListener("click", () => {
        showAllEvents = !showAllEvents;
        if (latestFeed !== null) renderFeed(latestFeed);
      });
      eventFooter.append(note, toggle);
    }

    filterBar.hidden = false;
    repoSection.hidden = false;
    eventSection.hidden = false;
    alertBanner.hidden = true;
  }

  async function refresh(signal: AbortSignal): Promise<void> {
    try {
      const response = await fetch("/api/git-ops", { signal });
      if (!response.ok) throw new Error(String(response.status));
      const feed = (await response.json()) as Feed;
      if (signal.aborted) return;
      latestFeed = feed;
      renderFeed(feed);
    } catch {
      if (signal.aborted) return;
      alertBanner.hidden = false;
      alertText.textContent =
        latestFeed !== null
          ? "GitOps history could not be refreshed. Showing the last known snapshot."
          : "GitOps history could not be loaded.";
      if (latestFeed === null) {
        status.textContent = "";
      }
    }
  }

  search.addEventListener("input", () => {
    if (latestFeed !== null) renderFeed(latestFeed);
  });

  const poller = createPoller({
    panel: root,
    intervalMs: 30_000,
    isPaused,
    run: refresh,
  });
  retryButton.addEventListener("click", () => {
    poller.triggerNow({ abortInFlight: true, ignorePause: true });
  });
  return {
    notify(): void {
      poller.notify();
    },
  };
}
